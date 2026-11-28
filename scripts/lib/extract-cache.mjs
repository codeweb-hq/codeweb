// Extractor scan cache (ENG-26): load, per-entry edge interning, and the final write. Moved verbatim
// from runExtract. docs/extractor-invariants.md maps the soundness argument (signatures, the three
// reuse tiers, the wholesale-flip transitions); the code that applies those gates lives in the
// stage that owns each product (extract-scan / extract-bind / extract-derive).

import { join, resolve } from 'node:path';
import { safeWritePath, workspaceIsLocal } from './trust.mjs'; // SEC-06 (no symlink is followed); finding 3: cache/fragment writes are rename-atomic (hooks + refresh read them concurrently)
import { sha1 } from './hash.mjs';
import { langOfPath } from './languages.mjs';

/**
 * F0: load the scan cache (keyed by content hash + engine mode + scanner version). A re-run reuses
 * cached symbol-discovery for byte-identical files and re-scans only changed ones — edge derivation
 * is still GLOBAL, so the fragment is identical with or without the cache. tree-sitter is its own
 * engine namespace (`+ts`) so class-qualified syms can't be served to a regex run, or vice versa.
 */
export function openScanCache({ opts, root, rel, files, jsonFiles, scannerVersion, engineMode, fs: { readFileSync } }) {
  // finding 10 signatures. rulesSig: role overrides are baked into cached nodes, so a rules change
  // invalidates the stamp tier wholesale. fileSig: products that resolve against the file SET
  // (re-export targets, import bindings) are only reusable while the list is unchanged.
  let rulesSig = 'none';
  try { rulesSig = sha1(readFileSync(join(root, 'codeweb.rules.json'), 'utf8')); } catch { /* absent */ }
  // fileSig spans the WHOLE resolution universe (json included): a json file appearing or vanishing
  // changes what specifiers resolve to, so cached binds/edges must invalidate exactly like a source
  // file add/delete. (jsonFiles is already sorted; rel preserves order.)
  const fileSig = sha1([...files.map(rel), ...jsonFiles.map(rel)].sort().join('\n'));
  let oldCache = null;
  // SEC-02: the cache is keyed by content hash, so a committed .codeweb/.scan-cache.json could seed
  // forged symbols and edges into a fresh map. Only a cache this machine wrote is reused.
  if (opts.cache && workspaceIsLocal(opts.cache)) { try { const c = JSON.parse(readFileSync(opts.cache, 'utf8')); if (c && c.version === scannerVersion && c.engine === engineMode) oldCache = c; } catch { /* corrupt/absent -> cold */ } }
  const newCache = opts.cache ? { version: scannerVersion, engine: engineMode, rulesSig, fileSig, files: Object.create(null) } : null;
  // finding 10: the STAMP TIER. A file whose mtime+size match its cache entry reuses every cached
  // per-file product (nodes, ranges, dynamic flag, re-export table, bindings, edges) without being
  // READ — warm extract drops from O(repo bytes) to O(changed bytes + one stat sweep). It trusts
  // the same stamps checkStaleness trusts; CODEWEB_VERIFY_FRESHNESS=1 or --full forces the
  // read+hash path, and a stamp mismatch (or missing product) falls back to it per file.
  const stampTier = !!(oldCache && !opts.full && process.env.CODEWEB_VERIFY_FRESHNESS !== '1' && oldCache.rulesSig === rulesSig);
  return { rulesSig, fileSig, oldCache, newCache, stampTier };
}

// finding #19 (T-19.1): per-entry edge interning — edges were 46 % of cache bytes as verbose
// objects. Stored form: `ids` (distinct endpoint ids, first-use order) + `edges` as
// [fromIdx, toIdx, kindIdx] triples, kindIdx into the CLOSED kind set the derive emits (weight is
// always 1). Encoded once at cache-write time from the in-memory object edges; replay decodes
// FRESH objects per run (cached state must never alias the live fragment).
const EDGE_KINDS = ['call', 'ref', 'inherit', 'test'];
const encodeEntryEdges = (edgeObjs) => {
  const ids = []; const idIdx = new Map();
  const ix = (v) => { let k = idIdx.get(v); if (k === undefined) { k = ids.length; ids.push(v); idIdx.set(v, k); } return k; };
  return { ids, edges: edgeObjs.map((e) => [ix(e.from), ix(e.to), EDGE_KINDS.indexOf(e.kind)]) };
};
export const decodeEntryEdges = (entry) => entry.edges.map(([f, t, k]) => ({ from: entry.ids[f], to: entry.ids[t], kind: EDGE_KINDS[k], weight: 1 }));

/** Write the cache back (best-effort). */
export function writeScanCache(cachePath, newCache, { absByRel, fileSyms, resolver }) {
  try {
    // finding #17: pyrex catch-up — files read AFTER the pre-bind sweep (e.g. a wholesale edge
    // re-derive pulled their text) record their from-import table now, so a migrating cache
    // converges to a computable rexSig in one wholesale run.
    for (const [r2, e] of Object.entries(newCache.files)) {
      if (langOfPath(r2)?.id !== 'python' || e.pyrex !== undefined) continue;
      const fabs2 = absByRel.get(r2);
      const rec2 = fabs2 && fileSyms.get(fabs2);
      if (!rec2 || rec2.text == null) continue; // never read this run: populated on its next read
      const table = resolver.pyReExportTableOf(r2);
      e.pyrex = table ? [...table].map(([local, v]) => [local, v.srcMod, v.orig]) : null;
    }
    // finding 10: cached nodes must not carry run-GLOBAL fields — `pub` is recomputed from the
    // package-entry walk every run, and a stale cached true could never be cleared. Copies only
    // (the live fragment keeps its pub flags).
    for (const e of Object.values(newCache.files)) {
      if (e.nodes) e.nodes = e.nodes.map((n) => { if (n.pub === undefined) return n; const { pub, ...rest } = n; return rest; });
      // finding #19 (T-19.1): edges are interned at write time — every entry holds decoded object
      // edges in memory (the edge loop (re)assigns them each run), encoded here in one pass.
      if (e.edges) { const enc = encodeEntryEdges(e.edges); e.ids = enc.ids; e.edges = enc.edges; }
    }
    // SEC-02: openScanCache only reuses a cache this machine vouched for, so the new one is ours.
    safeWritePath(resolve(cachePath), JSON.stringify(newCache), { origin: 'adopt' });
  } catch { /* cache is best-effort */ }
}
