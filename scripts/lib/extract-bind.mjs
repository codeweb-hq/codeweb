// Extractor stage 3, BIND (ENG-26): cross-file name resolution. Indexes the discovered symbols,
// scans re-export tables, computes the resolution-landscape signatures that gate cache reuse
// (docs/extractor-invariants.md), then binds each file's imports. Moved verbatim from runExtract.
// Each function takes the run context and returns the products it adds; the orchestrator merges
// them in, in this order: indexSymbols -> scanReExports -> computeSignatures -> bindImports.

import { join } from 'node:path';
import { createImportResolver, defaultExportOf } from './import-resolve.mjs'; // finding 25: cross-file name binding, one place
import { markPublicApi } from './edge-derive.mjs'; // finding #40: pub-API walk
import { sha1 } from './hash.mjs';
import { langOfPath, isJsTs } from './languages.mjs';

/** Symbol indexes plus the import resolver over the run's file universe. */
export function indexSymbols(run) {
  const { files, jsonFiles, rel, nodes, fileSyms, maskedOnce } = run;
  const { readFileSync } = run.fs;
  // finding 10: stamp-tier records carry no text — consumers pull it lazily, so an unchanged file
  // is read only when a landscape change (symbol set / file set) actually invalidates its cached
  // downstream products. On the no-change warm path nothing pulls, and the run does zero reads.
  const textOf = (fAbs, rec) => {
    if (rec.text == null) { try { rec.text = readFileSync(fAbs, 'utf8'); } catch { rec.text = ''; } }
    return rec.text;
  };

  // ---- index symbol names -> node ids ----
  const byName = new Map();
  for (const n of nodes) { if (!byName.has(n.label)) byName.set(n.label, []); byName.get(n.label).push(n.id); }

  // ---- resolve imports: aliases (for accurate cross-file calls) + import edges ----
  // relSet is the resolution universe: source files PLUS enumerated .json files (JSON tier —
  // membership only; nothing downstream ever reads a json file's content except the stamp pass).
  const relSet = new Set([...files.map(rel), ...jsonFiles.map(rel)]);
  const absByRel = new Map(files.map((f2) => [rel(f2), f2])); // Spec Q2: re-export resolution reads target modules
  const nodeIdSet = new Set(nodes.map((n) => n.id));
  const kindById = new Map(nodes.map((n) => [n.id, n.kind])); // for class-usage ref edges
  const anchorByFile = new Map(); // rel -> {id, loc} most-substantial symbol of the file
  for (const n of nodes) { const cur = anchorByFile.get(n.file); if (!cur || (n.loc || 0) > cur.loc) anchorByFile.set(n.file, { id: n.id, loc: n.loc || 0 }); }
  const anchorId = (r) => { const a = anchorByFile.get(r); return a ? a.id : null; };
  // finding 25: cross-file name binding — relative/Python module resolution, re-export chains,
  // member tables, and import binding — is lib/import-resolve.mjs's factory; the extractor
  // injects its context and keeps only cache replay/record around the calls.
  const resolver = createImportResolver({ rel, relSet, absByRel, fileSyms, textOf, maskedOnce, nodeIdSet, nodes });
  return { textOf, byName, absByRel, nodeIdSet, kindById, anchorId, resolver };
}

/**
 * Default exports, re-export tables (+ their signature `rexSig`), the barrel re-export edges, and
 * the public-API `pub` stamp. Sets `run.cacheDirty` when it (re)computes a cached product.
 */
export function scanReExports(run) {
  const { files, rel, root, fileSyms, newCache, oldCache, stampTier, fileSig, textOf, nodeIdSet, resolver, nodes, pkgOf, sources } = run;
  const { readFileSync } = run.fs;
  const { resolveReExport, reExportByFile, starReExportByFile } = resolver;
  const defaultExportByFile = new Map(); // rel -> node id of the single-symbol default export (if any)
  for (const [fabs, recd] of fileSyms) {
    const rr = rel(fabs);
    const entry = newCache && newCache.files[rr];
    let ds;
    // finding 10: the default-export id depends only on the file's own text+ranges, so a stamp-hit
    // record serves the cached value; the nodeIdSet guard below re-applies fresh every run.
    if (recd.text == null && entry && 'def' in entry) ds = entry.def;
    else {
      ds = defaultExportOf(rr, textOf(fabs, recd), new Set(recd.ranges.map((rg) => rg.name))) ?? null;
      if (entry) { entry.def = ds; run.cacheDirty = true; }
    }
    if (ds && nodeIdSet.has(ds)) defaultExportByFile.set(rr, ds);
  }
  // finding 10: the raw re-export tables resolve specifiers against the FILE SET only, so a
  // stamp-hit record's cached table is valid while the file list is unchanged (fileSig).
  const rexReuse = stampTier && oldCache.fileSig === fileSig;
  for (const f of files) {
    const fsRec = fileSyms.get(f); if (!fsRec) continue;
    const r = rel(f);
    if (!isJsTs(r)) continue; // JS/TS only (finding #11: .mts/.cts included)
    const entry = newCache && newCache.files[r];
    if (rexReuse && fsRec.text == null && entry && entry.rex) {
      resolver.loadJsReExports(r, entry.rex.map, entry.rex.stars);
      continue;
    }
    const { map, stars } = resolver.scanJsReExports(f, r, textOf(f, fsRec));
    if (entry) { entry.rex = { map: [...map].map(([exp2, v]) => [exp2, v.target, v.orig]), stars }; run.cacheDirty = true; }
  }
  // Round 2, finding #17 — re-export/from-import-table signature (`rexSig`). Cached per-file edges
  // and binds EMBED RESOLVED IDS reached through re-export chains (`export { x } from`, Python
  // `from .m import x`), and a chain retarget — flipping a barrel's `from './util'` to
  // `'./util2'` — changes ZERO symbols: symbolSig/bindSig could not see it, and the extended IE
  // generator's `rex` op reproduced today's engine replaying the consumer's STALE call edge (the
  // pre-#17 wholesale gate had the same blind spot the delta spec's trigger (e) names). rexSig is
  // sha1 over every file's canonical table — JS: sorted named re-exports + stars in source order
  // (order is resolution precedence); Py: the stored `pyrex` from-import triples — comparable only
  // while the file SET is unchanged (resolution is file-set-relative, and a fileSig change already
  // re-derives binds wholesale). A py file not read this run serves its cached `pyrex`; if any is
  // missing (cache built before this field), rexSig is null -> never equal -> one conservative
  // wholesale re-derive populates it (the write-time sweep below records it for every file read).
  for (const f of files) {
    const fsRec = fileSyms.get(f); if (!fsRec) continue;
    const r = rel(f);
    if (langOfPath(r)?.id !== 'python') continue;
    const entry = newCache && newCache.files[r];
    if (!entry || entry.pyrex !== undefined || fsRec.text == null) continue; // carried or unread
    const table = resolver.pyReExportTableOf(r);
    entry.pyrex = table ? [...table].map(([local, v]) => [local, v.srcMod, v.orig]) : null;
  }
  const rexSig = (() => {
    if (!newCache) return null;
    const parts = [];
    for (const f of files) {
      const r = rel(f);
      if (isJsTs(r)) {
        const map = reExportByFile.get(r);
        const stars = starReExportByFile.get(r);
        if (!map && !stars) continue;
        const rows = map ? [...map].map(([exp2, v]) => [exp2, v.target, v.orig]).sort((a, b) => (a[0] < b[0] ? -1 : 1)) : [];
        parts.push(r + '\x01' + JSON.stringify(rows) + '\x01' + JSON.stringify(stars || []));
      } else if (langOfPath(r)?.id === 'python') {
        const entry = newCache.files[r];
        if (!entry) continue;
        if (entry.pyrex === undefined) return null; // unknowable -> conservative re-derive
        if (entry.pyrex && entry.pyrex.length) parts.push(r + '\x01' + JSON.stringify(entry.pyrex));
      }
    }
    return sha1(parts.join('\n'));
  })();

  // v9: a BARREL IS A DEPENDENT. `export { X } from './impl'` means the barrel file must change when
  // X is renamed — the compiler counts that export specifier as a reference, and so must we (it was a
  // measured recall gap: index.ts barrels missing from every dependents answer). Named re-exports edge
  // the barrel's <module> to the resolved SYMBOL; `export *` edges it to the target's <module>
  // (file-level dependency — the names aren't enumerable without reading the target's exports).
  const reExportEdges = []; // [fromModuleId, toId] — appended with the import edges below
  for (const [r, map] of reExportByFile) {
    for (const { target, orig } of map.values()) {
      const resolved = resolveReExport(target, orig);
      if (resolved) reExportEdges.push([r + ':<module>', resolved]);
    }
  }
  for (const [r, stars] of starReExportByFile) {
    for (const target of stars) reExportEdges.push([r + ':<module>', target + ':<module>']);
  }
  // v10 PUBLIC API: symbols reachable from a package entrypoint (package.json main/module/browser/
  // bin/exports, followed through re-export chains) have callers the graph CANNOT see — everyone who
  // installs the package. Stamp them `pub: true` so answers stop implying "0 in-repo callers" means
  // "safe to rename/delete". JS/TS manifests only (other ecosystems: conventional entries, later).
  {
    // finding #40 (T-40.2): the walk is lib/edge-derive.markPublicApi (pure, no fs — the lib gets
    // readPkg + the statted `sources` membership); the orchestrator owns the single `pub` mutation
    // (order-safe — the walk never reads pub, so a returned ids-to-stamp Set is equivalent).
    const pubIds = markPublicApi({
      nodes, relFiles: files.map(rel), pkgOf, sources, reExportEdges,
      readPkg: (dir) => { try { return JSON.parse(readFileSync(join(root, dir, 'package.json'), 'utf8')); } catch { return null; } },
    });
    if (pubIds.size) { const byId = new Map(nodes.map((n) => [n.id, n])); for (const id of pubIds) { const n = byId.get(id); if (n) n.pub = true; } }
  }
  return { defaultExportByFile, rexSig, reExportEdges };
}

// Round-2 WS-D review — the closure-local magnet (#10's >=3-char guard left every 3+-char name
// exposed; the `dep` CI incident was one). A symbol whose range sits strictly inside another
// FUNCTION/METHOD body is lexically unreachable from other files in every lexically-scoped
// language here, so the cross-file bare-name fallback must never target it. Positive kinds only:
// unknown container kinds (ctags interfaces/structs/namespaces) leave members eligible — the
// conservative direction. PHP and Ruby are exempt (a PHP nested function becomes GLOBAL when the
// enclosing function runs; a Ruby nested def lands on the enclosing class) — their bare cross-file
// reach is already method-filtered at the fallback. Same-file resolution (sameFileByName) is
// untouched: WS-C's two legitimate short survivors are exactly that path.
function collectClosureLocals(r, ranges, out) {
  if (!ranges || ranges.length < 2 || langOfPath(r)?.nestedDefsEscape) return;
  const sorted = ranges.slice().sort((a, b) => a.start - b.start || b.end - a.end);
  const stack = []; // start-ascending open ranges; lazy-pop mirrors the enclosing-index sweep
  for (const rg of sorted) {
    while (stack.length && stack[stack.length - 1].end < rg.start) stack.pop();
    if (stack.some((p) => (p.kind === 'function' || p.kind === 'method')
      && p.start <= rg.start && p.end >= rg.end && !(p.start === rg.start && p.end === rg.end))) out.add(rg.id);
    stack.push(rg);
  }
}
// Eligibility is part of the resolution landscape, so it ANNOTATES symbolSig ('\u0001' marker):
// a nesting flip changes no node id, and an unannotated sig would replay every consumer's stale
// verdict (fallback hit or drop) wholesale — the same blind-spot class rexSig closed for barrels.
const symbolKey = (n, locals, defaults) => n.id + (locals.has(n.id) ? '\u0001' : '') + (n.exports ? '\u0002' : '') + (defaults.get(n.file) === n.id ? '\u0003' : '');

/**
 * The resolution-landscape signatures and the reuse verdicts they gate: symbolSig, pkgSig,
 * bindSig, rexStable, bindReuse, and the #17 name-delta dirty-label set (null = not eligible).
 */
export function computeSignatures(run) {
  const { opts, files, rel, nodes, fileSyms, pkgOf, crateOf, newCache, oldCache, stampTier, rulesSig, fileSig, defaultExportByFile, rexSig, byName } = run;
  // F9: global symbol signature — a hash of the discovered symbol-node id set (module nodes are derived,
  // so excluded). A file's edges depend ONLY on its own text + global symbol resolution (byName/alias),
  // so when the symbol set is unchanged AND a file's content is unchanged, that file's edges are
  // identical and may be reused. Any added/removed/renamed symbol flips the signature -> full re-derive
  // (correctness over speed). This is what makes warm-incremental byte-identical to a cold full extract.
  // Package boundaries participate in the signature: adding/removing a manifest changes bare-name
  // resolution, so cached per-file edges must invalidate then too. (Moved above the binding loop for
  // finding 10 — cached bindings gate on it.)
  // T3.1: a Rust package's crate name is part of its boundary — renaming the crate changes which
  // `use <crate>::…` lines are evidence, so it must invalidate cached edges like a manifest move.
  const pkgBoundaries = [...new Set(files.map((f) => pkgOf(rel(f))))].sort().map((p) => (crateOf?.(p) ? p + '\x01' + crateOf(p) : p));
  const closureLocalIds = new Set();
  for (const [fAbs2, rec2] of fileSyms) collectClosureLocals(rel(fAbs2), rec2.ranges, closureLocalIds);
  const nodeEligibility = new Map(nodes.map(n => [n.id, symbolKey(n, closureLocalIds, defaultExportByFile)]));
  const symbolSig = sha1([...nodeEligibility.values()].sort().join('\n') + '\0' + pkgBoundaries.join('\n'));
  if (newCache) newCache.defaultExports = [...defaultExportByFile];
  const pkgSig = sha1(pkgBoundaries.join('\n')); // finding #17: pkg-boundary repartition alone (zero label delta) must stay a wholesale flip

  // finding 10: cached bindings embed RESOLVED target ids/files, so they are reusable only while
  // both the symbol set and the file list stand still — the same rule the F9 edge cache lives by.
  // finding #17: ... AND the re-export landscape (rexSig): a barrel/from-import retarget changes
  // zero symbols but re-aims the resolved ids cached binds embed. rexStable additionally requires
  // an unchanged file SET — stored py tables are file-set-relative, so cross-file-set comparison
  // would compare stale-vs-stale (accepted cost: a file add/delete that changes NO symbol now
  // re-derives once instead of replaying — strictly safer than the corner it closes).
  const rexStable = !!(oldCache && oldCache.fileSig === fileSig && rexSig != null && oldCache.rexSig === rexSig);
  const bindSig = sha1(symbolSig + '\0' + fileSig);
  const bindReuse = stampTier && oldCache.bindSig === bindSig && rexStable;
  if (oldCache && (oldCache.bindSig !== bindSig || oldCache.symbolSig !== symbolSig || oldCache.fileSig !== fileSig || oldCache.rexSig !== rexSig)) run.cacheDirty = true;

  // ---- finding #17: name-delta invalidation --------------------------------------------------
  // A symbolSig flip used to re-derive EVERY file's binds and edges (full re-read) — adding one
  // function was 2.3x the noop floor. When the flip is a pure NAME delta, only files that could
  // SEE the delta re-derive: dirty labels = labels whose sorted def-id lists differ between the
  // old cache's nodes and the live nodes (both at this pre-module-node point — cached entries
  // never contain module nodes, so the domains match by construction). A file's cached products
  // replay only under per-file rules (below) whose union provably covers every byName consumer —
  // the has() gate, the pkg-scoped unique fallback, and every ambiguity transition (0->1, 1->2,
  // 2->1, 1->1' retarget) is a def-list change on that label.
  // WHOLESALE-FLIP transitions (delta ineligible, full re-derive as today):
  //   (a) pkgSig moved — pkgOf repartitions inPkg with zero label delta;
  //   (b) fileSig changed — specifier + <module> landscape (add/delete);
  //   (c) old cache lacks the #17 fields (cand/bindCand/bindDeps, py pyrex) — additive migration,
  //       no extra version bump: one wholesale run records them;
  //   (d) --full / CODEWEB_VERIFY_FRESHNESS=1;
  //   (e) the re-export landscape moved (rexSig, incl. its py (srcMod,orig)-membership belt below)
  //       — forwarding flips retarget OTHER files' chains with zero label delta, and Py chains are
  //       also walked at EDGE time via resolveFileMember, invisible to consumers' cand/bindDeps;
  //   (f) kill-switch CODEWEB_NAME_DELTA=0 — wholesale for edges AND binds (rollback lever; both
  //       paths emit identical bytes, only wall-time moves).
  const deltaDirty = (() => {
    if (!oldCache || opts.full || process.env.CODEWEB_VERIFY_FRESHNESS === '1') return null; // (d)
    if (process.env.CODEWEB_NAME_DELTA === '0') return null;                                 // (f)
    if (oldCache.rulesSig !== rulesSig) return null;    // role verdicts baked into cached edges (finding #10 / R5)
    if (oldCache.symbolSig === symbolSig) return null;  // today's wholesale-valid path — untouched
    if (oldCache.fileSig !== fileSig) return null;      // (b)
    if (oldCache.pkgSig !== pkgSig) return null;        // (a)
    if (!rexStable) return null;                        // (e)
    for (const [r2, e] of Object.entries(oldCache.files)) {                                  // (c)
      if (!e.nodes || !e.ranges || !e.hash || e.cand === undefined || !e.bind || e.bindCand === undefined || e.bindDeps === undefined) return null;
      if (langOfPath(r2)?.id === 'python' && e.pyrex === undefined) return null;
    }
    // (e) py belt: a changed .py file whose OWN def set moved can retarget an edge-time chain that
    // lands on it (pyReExportResolve's nodeIdSet.has(srcMod:orig)) — invisible to cand/bindDeps
    // even with every TABLE unchanged (rexStable). Wholesale iff any (srcMod, orig) pair named by
    // ANY stored table changed membership in srcMod's own node-id set.
    const pyPairs = []; // [srcMod, orig]
    for (const e of Object.values(oldCache.files)) {
      if (e.pyrex) for (const [, srcMod, orig] of e.pyrex) pyPairs.push([srcMod, orig]);
    }
    if (pyPairs.length) {
      for (const [srcMod, orig] of pyPairs) {
        const o = oldCache.files[srcMod], nw = newCache.files[srcMod];
        if (!o || !nw) continue;               // srcMod outside the universe -> fileSig owns it
        if (o.hash === nw.hash) continue;      // unchanged file: same defs
        const id = srcMod + ':' + orig;
        const oldHas = o.nodes.some((n) => n.id === id);
        const newHas = (nw.nodes || []).some((n) => n.id === id);
        if (oldHas !== newHas) return null;    // chain landing pad appeared/vanished -> wholesale
      }
    }
    // dirty labels: def-id-list delta per label, old vs new, bidirectional by construction.
    // WS-D review: both lists carry the closure-local eligibility marker (same '\u0001' scheme as
    // symbolSig) — a nesting flip keeps the id but moves the marker, and the label MUST dirty then
    // (the fallback's verdict on it changed while cand/bindDeps see nothing).
    const oldLocal = new Set();
    for (const [r2, e] of Object.entries(oldCache.files)) collectClosureLocals(r2, e.ranges, oldLocal);
    const oldDefaults = new Map(oldCache.defaultExports || []);
    const oldByLabel = new Map();
    for (const e of Object.values(oldCache.files)) {
      for (const n of e.nodes) { let l = oldByLabel.get(n.label); if (!l) oldByLabel.set(n.label, l = []); l.push(symbolKey(n, oldLocal, oldDefaults)); }
    }
    const dirty = new Set();
    for (const [label, ids] of byName) {
      const o = oldByLabel.get(label);
      if (!o) { dirty.add(label); continue; }
      const a = ids.map((id) => nodeEligibility.get(id)).sort(), b = o.sort();
      if (a.length !== b.length || a.some((v, i2) => v !== b[i2])) dirty.add(label);
    }
    for (const label of oldByLabel.keys()) if (!byName.has(label)) dirty.add(label);
    return dirty;
  })();
  return { closureLocalIds, symbolSig, pkgSig, rexStable, bindSig, bindReuse, deltaDirty };
}

/** Bind every file's imports (or replay the cached binding). Sets `run.cacheDirty` on a re-bind. */
export function bindImports(run) {
  const { files, rel, fileSyms, newCache, oldCache, bindReuse, deltaDirty, resolver, textOf, anchorId, defaultExportByFile, kindById } = run;
  const aliasByFile = new Map();   // fileAbs -> Map(localName -> symbolId in the target file) [named/default value]
  const nsAliasByFile = new Map(); // fileAbs -> Map(localName -> target REL file) [namespace/default OBJECT, for member access]
  const namespaceOnlyByFile = new Map(); // ES namespaces expose exports, unlike a default object/class.
  const classAliasByFile = new Map(); // fileAbs -> Map(localName -> CLASS node id) [default import whose default export is a class — for instanceof/static-method ref edges]
  const externalByFile = new Map();
  const evidenceByFile = new Map(); // fileAbs -> T3.1 bare-name evidence (open/broken/stars/starHints)
  const importEdges = [];
  const bindReplayed = new Set(); // rel paths whose bind was REPLAYED this run — the edge rule's third conjunct

  for (const f of files) {
    const fsRec = fileSyms.get(f); if (!fsRec) continue;
    const r = rel(f), lang = langOfPath(r);
    const bindEntry = newCache && newCache.files[r];
    const replayBind = (b) => {
      if (b.a.length) aliasByFile.set(f, new Map(b.a));
      if (b.ns.length) nsAliasByFile.set(f, new Map(b.ns));
      if (b.cls.length) classAliasByFile.set(f, new Map(b.cls));
      if (b.external?.length) externalByFile.set(f, new Set(b.external));
      if (b.namespace?.length) namespaceOnlyByFile.set(f, new Set(b.namespace));
      if (b.ev) evidenceByFile.set(f, b.ev);
      for (const pair of b.ie) importEdges.push(pair);
      bindReplayed.add(r);
    };
    if (bindReuse && fsRec.text == null && bindEntry && bindEntry.bind) { // finding 10: replay cached bindings
      replayBind(bindEntry.bind);
      continue;
    }
    // finding #17 (T-17.3): per-file bind replay under a name delta — stamp unchanged (text never
    // pulled), fileSig+pkgSig unchanged (eligibility above), bindCand ∩ dirty = ∅, and every file
    // in bindDeps content-unchanged (ns targets included: deriveFileEdges resolves members against
    // their live symbol tables). Ineligible/intersecting -> re-bind this file only (lazy textOf).
    if (deltaDirty && fsRec.text == null && bindEntry && bindEntry.bind
        && bindEntry.bindCand && !bindEntry.bindCand.some((n) => deltaDirty.has(n))
        && bindEntry.bindDeps && bindEntry.bindDeps.every((d) => {
          const o = oldCache.files[d], nw = newCache.files[d];
          return o && nw && o.hash === nw.hash;
        })) {
      replayBind(bindEntry.bind);
      continue;
    }
    const { amap, nsmap, classmap, external, namespace, edges: bindEdges, deps, bindCand, evidence } = resolver.bindFileImports({
      fAbs: f, r, isPy: lang?.id === 'python', isCpp: lang?.family === 'c', text: textOf(f, fsRec), aId: anchorId(r), defaultExportByFile, kindById,
    });
    for (const pair of bindEdges) importEdges.push(pair);
    if (amap.size) aliasByFile.set(f, amap);
    if (nsmap.size) nsAliasByFile.set(f, nsmap);
    if (classmap.size) classAliasByFile.set(f, classmap);
    if (external.size) externalByFile.set(f, external);
    if (namespace.size) namespaceOnlyByFile.set(f, namespace);
    if (evidence) evidenceByFile.set(f, evidence);
    if (bindEntry) {
      bindEntry.bind = { a: [...amap], ns: [...nsmap], cls: [...classmap], external: [...external], namespace: [...namespace], ie: bindEdges, ...(evidence ? { ev: evidence } : {}) };
      bindEntry.bindDeps = [...deps].sort();   // finding #17 (T-17.3)
      bindEntry.bindCand = [...bindCand].sort();
      run.cacheDirty = true;
    }
  }
  return { aliasByFile, nsAliasByFile, namespaceOnlyByFile, classAliasByFile, externalByFile, evidenceByFile, importEdges, bindReplayed };
}
