// codeweb side-effect-free shared helpers (finding 24). lib/cli.mjs installs a module-level
// stdout EPIPE handler the moment it is imported — correct for CLIs, wrong for pure stages and
// libraries that only want a constant. The pure pieces live here; cli.mjs re-exports them so
// existing importers keep working, and anything that needs SRC_RE or capList without process
// plumbing imports THIS module.

import { SRC_EXTS, extsRe } from './languages.mjs';

// One truth for "what counts as a mappable source file" — the extractor's SRC list, mirrored
// here for the hooks (Spec E consolidation; the hooks previously trailed the extractor's list).
// finding #11: `.mts/.cts` join — the NodeNext ext-remap table maps `./h.mjs` specifiers to
// `.mts` sources, which only means something if those files are enumerated in the first place.
// `cpp|cc|cxx|hpp|hh|hxx` join for C++ and `c|h` for C (charter non-goal 8 / amendment A2). `.h`
// is claimed by C: it is the header extension of BOTH languages, and extension is the only
// evidence a static reader has — so it maps to the language whose extension it unambiguously is,
// and a C++ project's headers still map (the two share one rule set).
// ENG-26: built from lib/languages.mjs, the one extension table (source string unchanged).
export const SRC_RE = extsRe(SRC_EXTS);

// The extractor and advisory hooks share the same excluded directory scope.
export const EXTRACTION_SKIP = /(^|[\\/])(node_modules|\.git|dist|build|out|vendor|third_party|\.codeweb|coverage)([\\/]|$)/;

// finding 17: THE scan-cache filename — run.mjs, the post-edit hook, and refresh.mjs previously
// used three different names for the same workspace (the first hook fire after every map ran a
// cold full re-scan). Engine-namespaced; callers must also agree on engine flags (they do).
export const SCAN_CACHE_NAME = '.scan-cache.json';

/** Signed-delta formatter for renderers ("+3", "-2", "+0" — a delta always shows its direction). */
export const sign = (n) => (n >= 0 ? `+${n}` : `${n}`);

/**
 * Shared list-truncation for budgeted output: keep the first `limit` items and describe the rest,
 * so a tool can return top-N + an explicit remainder instead of an unbounded dump (no silent caps).
 * limit == null / Infinity -> untouched.
 */
export function capList(items, limit, offset = 0) {
  const all = Array.isArray(items) ? items : [];
  const off = Number.isFinite(offset) && offset > 0 ? Math.floor(offset) : 0;
  if (limit == null || !Number.isFinite(limit)) {
    return { items: off ? all.slice(off) : all, total: all.length, offset: off, truncated: false, remaining: 0 };
  }
  const lim = Math.max(0, Math.floor(limit));
  const slice = all.slice(off, off + lim);
  const remaining = Math.max(0, all.length - (off + slice.length));
  return { items: slice, total: all.length, offset: off, truncated: remaining > 0, remaining };
}
