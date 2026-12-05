// codeweb import/re-export resolution (finding 25) — the one place cross-file names bind.
// A pure FACTORY over injected context: the extractor hands in its file universe (rel/relSet/
// absByRel), the per-file records (fileSyms + lazy textOf), the mask memo, and the discovered
// node id set; everything else — relative-import candidates, Python module resolution, JS/TS
// re-export chains (renamed + `export *`), Python from-import re-export tables, unique-member
// lookup, and per-file import BINDING — lives here with no module-global state and no IO of its
// own. Bodies moved verbatim from the extractor; resolution order and precision gates unchanged
// (pinned by the A/B fragment equivalence and the recall suites).

import { dirname, resolve } from 'node:path';
import { familyOf, langOfPath } from './languages.mjs';

// Finding #11: NodeNext/node16 TypeScript REQUIRES relative specifiers spelled with the EMITTED
// extension (`./x.js` for `./x.ts`) — on-disk-miss remaps recover the source file. One exported
// table + one candidate builder shared by resolveImport AND the extractor's pub-entrypoint walk
// (extract-symbols already imports this module), so the two lists provably cannot drift — the
// pub-walk copy had already lost `.tsx/.jsx//index.mjs`.
export const EXT_REMAP = { '.js': ['.ts', '.tsx'], '.mjs': ['.mts'], '.cjs': ['.cts'], '.jsx': ['.tsx'] };
// JSON config tier: `.json` probes LAST in both lists — Node's own require() order (.js before
// .json), so no code specifier that resolved before can flip target; a `.json` hit is a pure
// recall addition. Membership stays caller-owned: candidates only land when the extractor
// enumerated the file into relSet.
const DIRECT_EXTS = ['.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx', '.json'];
const INDEX_CANDS = ['/index.js', '/index.ts', '/index.mjs', '/index.tsx', '/index.jsx', '/index.cjs', '/index.mts', '/index.cts', '/index.json'];

/**
 * Ordered resolution candidates for a relative-import base path. Candidate STRINGS only —
 * membership (relSet / the pub-walk's statted `sources`) stays caller-owned. Order is the
 * precedence contract: base itself, direct extensions, ext remaps, index files. Direct exts stay
 * BEFORE remaps, so an on-disk `x.js` always wins over `x.ts` — Node runtime semantics, a
 * DELIBERATE divergence from tsc (which probes substituted `x.ts`/`x.tsx` before the literal
 * `x.js`, presuming `.js` is its own emit). That keeps every remap a pure recall addition: no
 * specifier that resolved before can flip target (pinned by import-nodenext i6). Within a key,
 * tsc's substitution order (`.ts` before `.tsx`) is kept.
 */
export function importCandidates(base) {
  const out = [base];
  for (const e of DIRECT_EXTS) out.push(base + e);
  for (const key of Object.keys(EXT_REMAP)) {
    if (base.endsWith(key)) for (const ext of EXT_REMAP[key]) out.push(base.slice(0, -key.length) + ext);
  }
  const idx = base.replace(/\/+$/, '');
  for (const e of INDEX_CANDS) out.push(idx + e);
  return out;
}

// A file's DEFAULT EXPORT, when it is a single named symbol defined in that file (`export default
// class X` / `export default function X` / `export default X;` / `export { X as default }` /
// `module.exports = X`). Returns its node id, else null (an object/array/expression default — e.g.
// `export default { merge, ... }` — has no single owning symbol, so a default import of it is a
// MODULE dependency). Lets a default import attribute its coarse edge to the real exported symbol
// (AxiosError) instead of an arbitrary anchor, while object-default barrels (utils) fall back to <module>.
export function defaultExportOf(r, text, names) {
  let m;
  if ((m = /export\s+default\s+(?:abstract\s+)?(?:async\s+)?(?:class|function\s*\*?)\s+([A-Za-z_$][\w$]*)/.exec(text)) && names.has(m[1])) return r + ':' + m[1];
  if ((m = /export\s*\{[^}]*?\b([A-Za-z_$][\w$]*)\s+as\s+default\b/.exec(text)) && names.has(m[1])) return r + ':' + m[1];
  if ((m = /export\s+default\s+([A-Za-z_$][\w$]*)\s*;/.exec(text)) && names.has(m[1])) return r + ':' + m[1];
  if ((m = /module\.exports\s*=\s*([A-Za-z_$][\w$]*)\s*;/.exec(text)) && names.has(m[1])) return r + ':' + m[1];
  return null;
}

// T3.1 (ENG-31): an unresolvable import is evidence only for a file it names.
/** What an import specifier or dotted module names: its last segment (`@/lib/sum` -> sum, `../ui/index.js` -> ui, `a.b.c` -> c). */
export function specHint(spec, sep = '/') {
  const parts = String(spec).split('?')[0].split(sep).filter((p) => p && p !== '.' && p !== '..');
  let last = parts.pop();
  if (last == null) return null;
  if (sep === '/') last = last.replace(/\.(?:[cm]?[jt]sx?|json)$/, '');
  if (last === 'index' && parts.length) last = parts.pop();
  return last || null;
}
export function createImportResolver({ rel, relSet, absByRel, fileSyms, textOf, maskedOnce, nodeIdSet, nodes }) {
  // Spec Q4: a Python from-import is module-level code — the SITE (<module>) owns its import edge;
  // the node is created on demand by ensureModuleNode when the edges are appended.
  const pyImportOrigin = (r2) => r2 + ':<module>';
  function resolveImport(fromAbs, spec) {
    if (!/^[.]/.test(spec)) return null; // local relative imports only
    const r = rel(resolve(dirname(fromAbs), spec)).replace(/\\/g, '/');
    for (const c of importCandidates(r)) if (relSet.has(c)) return c;
    return null;
  }
  // C++ `#include "…"`: the quoted form is the project-local one (the angle-bracket form is the
  // system/search-path one and is never resolved here — a guess is worse than an absent edge).
  // Unlike a JS specifier it is NOT dot-relative, and it resolves against the includer's directory
  // FIRST and the target root second (the two cases `-I.` covers in every real build), so it needs
  // its own resolver rather than a prefix bolted onto resolveImport.
  function resolveInclude(fromAbs, spec) {
    if (/^[\\/]/.test(spec) || /^[A-Za-z]:/.test(spec)) return null; // absolute include -> outside the repo universe
    const here = rel(resolve(dirname(fromAbs), spec)).replace(/\\/g, '/');
    if (relSet.has(here)) return here;
    const fromRoot = spec.replace(/\\/g, '/').replace(/^\.\//, '');
    if (relSet.has(fromRoot)) return fromRoot;
    // The `include/` + `src/` split — C++'s dominant layout — resolves by NEITHER rule: the spec is
    // relative to a `-I` search path that lives in a build file codeweb does not read. Fall back to
    // a UNIQUE path-suffix match, the same evidence rule resolvePyModule uses for absolute imports:
    // exactly one candidate is a fact about the repo, two or more is a guess and drops.
    let best = null;
    for (const rp of relSet) {
      if (!rp.endsWith('/' + fromRoot)) continue;
      if (best) return null; // ambiguous -> never guess
      best = rp;
    }
    return best;
  }
  // Resolve a Python module spec to a repo-relative file (`x.py` or a package's `x/__init__.py`).
  //   level > 0 -> RELATIVE: climb `level` package dirs from the importing file, then append the dotted
  //               path. Anchored to the file's real location, so it can't collide with stdlib.
  //   level = 0 -> ABSOLUTE: suffix-match the dotted path against known files (sys.path roots unknown).
  //               Require >=2 segments so `import json`/`import os` can't grab a local single-name package
  //               (e.g. flask's own src/flask/json); the shortest match wins (deterministic).
  const pyFile = (stem) => { if (!stem) return null; for (const c of [stem + '.py', stem + '/__init__.py']) if (relSet.has(c)) return c; return null; };
  // T3.1: does an absolute dotted module start with a name the repo's Python tree has (a package
  // directory or module file anywhere)? If not, it is a third-party import, not a broken one.
  let pyNames = null;
  function inRepoPyRoot(dotted) {
    if (!pyNames) {
      pyNames = new Set();
      for (const rp of relSet) if (langOfPath(rp)?.id === 'python') for (const seg of rp.replace(/\.[^./]+$/, '').split('/')) pyNames.add(seg);
    }
    return pyNames.has(dotted.split('.')[0]);
  }
  function resolvePyModule(fromAbs, level, dotted) {
    const parts = dotted ? dotted.split('.').filter(Boolean) : [];
    if (level > 0) {
      let baseAbs = dirname(fromAbs);
      for (let i = 1; i < level; i++) baseAbs = dirname(baseAbs);
      const baseRel = rel(baseAbs).replace(/\\/g, '/');
      return pyFile([baseRel, ...parts].filter(Boolean).join('/'));
    }
    // Spec Q1: a SINGLE-segment absolute import resolves only when it names the repo's OWN
    // top-level package — rooted at '' or 'src/' exactly (src-layout), never by suffix. That keeps
    // `import json`/`import os` from grabbing a NESTED in-repo package (flask's src/flask/json)
    // while `from flask import render_template` inside flask's repo finally resolves.
    if (parts.length === 1) {
      for (const c of [parts[0] + '/__init__.py', 'src/' + parts[0] + '/__init__.py', parts[0] + '.py', 'src/' + parts[0] + '.py']) {
        if (relSet.has(c)) return c;
      }
      return null;
    }
    if (parts.length < 2) return null;
    const tail = parts.join('/');
    let best = null;
    for (const rp of relSet) {
      const hit = rp === tail + '.py' || rp.endsWith('/' + tail + '.py') || rp === tail + '/__init__.py' || rp.endsWith('/' + tail + '/__init__.py');
      if (hit && (!best || rp.length < best.length || (rp.length === best.length && rp < best))) best = rp;
    }
    return best;
  }
  // ---- JS/TS re-export resolution (precision-safe, file-anchored) ---------------------------------
  // `export { x as y } from './impl'` re-exports impl's `x` under the public name `y` WITHOUT defining a
  // symbol in the barrel — so a downstream `import { y } from './barrel'` has no `barrel:y` node to bind
  // to, and the call to `y()` was silently dropped (the name-changing-indirection gap: the one case grep
  // also can't follow by the original name). Build, per file, a table of exported-name -> {target, orig}
  // and resolve it TRANSITIVELY (a re-export of a re-export) so an import of a renamed re-export binds to
  // the real underlying symbol. v9: `export * from './m'` chains resolve too — a barrel that star-forwards
  // a module no longer swallows the edge (one of the two measured recall gaps in the oracle A/B).
  const esReExportRe = /export\s*\{([^}]*)\}\s*from\s*['"]([^'"]+)['"]/g;
  const esStarReExportRe = /export\s*\*\s*from\s*['"]([^'"]+)['"]/g; // plain form only (`export * as ns` binds a namespace, not names)
  const reExportByFile = new Map();     // rel file -> Map(exportedName -> { target: rel file, orig })
  const starReExportByFile = new Map(); // rel file -> [target rel files, in source order]

    /** Scan one JS/TS file's re-export declarations into the tables. Returns { map, stars } for the caller's cache. */
    function scanJsReExports(fAbs, relPath, text) {
    const map = new Map();
    let m;
    esReExportRe.lastIndex = 0;
    while ((m = esReExportRe.exec(text))) {
      const target = resolveImport(fAbs, m[2]); if (!target) continue;
      for (const part of m[1].split(',')) {
        const seg = part.trim().split(/\s+as\s+/);
        const orig = (seg[0] || '').trim(), exported = (seg[seg.length - 1] || '').trim();
        if (orig && orig !== 'default') map.set(exported, { target, orig });
      }
    }
    // Local export clauses also change the namespace surface without changing any symbol id.
    // Retain them in the re-export signature so a cached consumer cannot replay a removed alias.
    const localCode = maskedOnce(relPath, 'js', text);
    for (const local of localCode.matchAll(/\bexport\s*\{([^}]*)\}(?!\s*from\b)/g)) {
      for (const part of local[1].split(',')) {
        const pair = part.trim().split(/\s+as\s+/);
        if (/^[A-Za-z_$][\w$]*$/.test(pair[0]) && /^[A-Za-z_$][\w$]*$/.test(pair.at(-1))) map.set(pair.at(-1), { target: relPath, orig: pair[0] });
      }
    }
    if (map.size) reExportByFile.set(relPath, map);
    const stars = [];
    esStarReExportRe.lastIndex = 0;
    while ((m = esStarReExportRe.exec(text))) {
      const target = resolveImport(fAbs, m[1]);
      if (target) stars.push(target);
    }
    if (stars.length) starReExportByFile.set(relPath, stars);
      return { map, stars };
    }
    /** Cache replay: install a previously scanned file's re-export table without reading it. */
    function loadJsReExports(relPath, mapPairs, stars) {
      if (mapPairs.length) reExportByFile.set(relPath, new Map(mapPairs.map(([exp2, target, orig]) => [exp2, { target, orig }])));
      if (stars.length) starReExportByFile.set(relPath, stars);
    }

  // Resolve `targetRel`'s exported `name` to a real symbol node id, following renamed re-export chains
  // and `export *` forwards (first star target that resolves wins — source order, deterministic).
  // Returns the node id or null (unknown name / dead-ends at a non-symbol). Cycle-guarded.
  // finding #17: `visit` (optional) observes EVERY file the walk consults — dead ends included —
  // so bind-time callers can record their true file dependencies (bindDeps).
  function resolveReExport(targetRel, name, seen, visit) {
    if (visit) visit(targetRel);                 // consulted: its symbol set decides the hit below
    const key = targetRel + ':' + name;
    if (nodeIdSet.has(key)) return key;          // a real symbol in the target file
    seen = seen || new Set();
    if (seen.has(key)) return null;              // re-export cycle -> give up (no phantom edge)
    seen.add(key);
    const reMap = reExportByFile.get(targetRel);
    const hop = reMap && reMap.get(name);
    if (hop) { const hit = resolveReExport(hop.target, hop.orig, seen, visit); if (hit) return hit; }
    for (const star of starReExportByFile.get(targetRel) || []) {
      const hit = resolveReExport(star, name, seen, visit);
      if (hit) return hit;
    }
    return null;
  }

  // v6: methods carry owner-qualified ids (`file:Type.method`), so a member access resolved by FILE +
  // NAME (`X.from()` where X is an import alias of `file`) can no longer assume `file:name` exists.
  // This map answers "the one member called `name` in `file`" — exactly one match resolves; several
  // same-named methods across owners is ambiguous and stays dropped (precision over recall).
  const AMBIGUOUS_MEMBER = Symbol('ambiguous');
  const memberByFile = new Map(); // `${file}:${label}` -> qualified id | AMBIGUOUS_MEMBER
  for (const n of nodes) {
    const key = n.file + ':' + n.label;
    if (key === n.id) continue; // top-level symbol — nodeIdSet already resolves it
    memberByFile.set(key, memberByFile.has(key) ? AMBIGUOUS_MEMBER : n.id);
  }
  // `file:name` if it exists as a node id, else the unique qualified member, else null.
  // Spec Q2: resolve name N in Python module M through M's own `from X import N` re-exports
  // (flask's `from .templating import render_template as render_template`). Bounded depth,
  // masked text (a docstring can't fabricate a re-export), deterministic first-match.
  // finding 8: this used to re-mask the module and re-scan its from-imports on EVERY invocation —
  // once per unresolved pkg.member call site and per imported name (70% of a Python-corpus
  // extract). Two memos make it a table lookup with byte-identical results: the per-module
  // re-export table (local name -> {srcMod, orig}, first valid binding wins — the old scan order),
  // and the (module, name) -> id|null result. Null results are cached only from depth-0 calls, so a
  // depth-budget-truncated null can never mask a resolvable chain.
  const pyReExportTables = new Map(); // moduleRel -> Map(local -> {srcMod, orig}) | null
  const pyReExportTableOf = (moduleRel) => {
    if (pyReExportTables.has(moduleRel)) return pyReExportTables.get(moduleRel);
    const modAbs = absByRel.get(moduleRel);
    const rec = modAbs && fileSyms.get(modAbs);
    let table = null;
    if (rec) {
      table = new Map();
      const re = /^[ \t]*from\s+(\.*)([\w.]*)\s+import\s+(.+)$/gm;
      const masked = maskedOnce(moduleRel, 'py', textOf(modAbs, rec));
      let mm;
      while ((mm = re.exec(masked))) {
        for (const part of mm[3].replace(/[()]/g, '').split(',')) {
          const seg = part.trim().split(/\s+as\s+/);
          const orig = (seg[0] || '').trim(), local = (seg[seg.length - 1] || '').trim();
          if (!orig || orig === '*' || !local || table.has(local)) continue;
          const srcMod = resolvePyModule(modAbs, mm[1].length, mm[2]);
          if (srcMod && srcMod !== moduleRel) table.set(local, { srcMod, orig });
        }
      }
    }
    pyReExportTables.set(moduleRel, table);
    return table;
  };
  // finding #17: the memo stores {out, files} — the files the computed walk consulted below this
  // node — so a memo HIT can replay them into a caller's `visit` collector; without that, bindDeps
  // would depend on which file bound FIRST (order-dependent, and deep chains would go unrecorded).
  const pyReExportMemo = new Map(); // `${moduleRel}\x00${name}` -> {out: id|null, files: [...]}
  const pyReExportResolve = (moduleRel, name, depth = 0, visit = null) => {
    if (depth > 3) return null;
    if (visit) visit(moduleRel);
    const direct = moduleRel + ':' + name;
    if (nodeIdSet.has(direct)) return direct;
    const memoKey = moduleRel + '\x00' + name;
    if (pyReExportMemo.has(memoKey)) {
      const m = pyReExportMemo.get(memoKey);
      if (visit) for (const f of m.files) visit(f);
      return m.out;
    }
    const hit = pyReExportTableOf(moduleRel)?.get(name);
    const childFiles = [];
    const collect = (f) => { childFiles.push(f); if (visit) visit(f); };
    const out = hit ? pyReExportResolve(hit.srcMod, hit.orig, depth + 1, collect) : null;
    if (out != null || depth === 0) pyReExportMemo.set(memoKey, { out, files: childFiles });
    return out;
  };
  const exportSurfaces = new Map();
  const nodesByFile = new Map();
  for (const n of nodes) { if (!nodesByFile.has(n.file)) nodesByFile.set(n.file, []); nodesByFile.get(n.file).push(n); }
  const exportSurface = (fileRel) => {
    if (exportSurfaces.has(fileRel)) return exportSurfaces.get(fileRel);
    const surface = new Map();
    const abs = absByRel.get(fileRel), record = abs && fileSyms.get(abs);
    const code = record ? maskedOnce(fileRel, 'js', textOf(abs, record)) : '';
    const lines = code.split(/\r?\n/);
    for (const n of nodesByFile.get(fileRel) || []) if (n.exports && n.kind !== 'module') {
      if (!/\bexport\s+default\b/.test(lines[n.line - 1] || '')) surface.set(n.label, n.id);
      else surface.set('default', n.id);
    }
    for (const m of code.matchAll(/\bexport\s*\{([^}]*)\}(?!\s*from\b)/g)) {
      for (const part of m[1].split(',')) {
        const pair = part.trim().split(/\s+as\s+/), id = fileRel + ':' + pair[0];
        if (nodeIdSet.has(id)) surface.set(pair.at(-1), id);
      }
    }
    exportSurfaces.set(fileRel, surface);
    return surface;
  };
  const resolveExportMember = (fileRel, name, seen = new Set()) => {
    const key = fileRel + ':' + name;
    if (seen.has(key)) return null;
    const next = new Set(seen); next.add(key);
    const direct = exportSurface(fileRel).get(name); if (direct) return direct;
    const hop = reExportByFile.get(fileRel)?.get(name);
    if (hop) return resolveExportMember(hop.target, hop.orig, next);
    if (name === 'default') return null; // export-star does not forward default
    const hits = new Set((starReExportByFile.get(fileRel) || []).map(f => resolveExportMember(f, name, next)).filter(Boolean));
    return hits.size === 1 ? [...hits][0] : null;
  };
  const resolveFileMember = (fileRel, name, { exportsOnly = false } = {}) => {
    if (exportsOnly) return resolveExportMember(fileRel, name);
    const exact = fileRel + ':' + name;
    if (nodeIdSet.has(exact)) return exact;
    const m = memberByFile.get(exact);
    if (m && m !== AMBIGUOUS_MEMBER) return m;
    // Spec Q2 (member path): `flask.render_template(...)` through `import flask` — the member is a
    // re-export in the package __init__; follow it exactly like the from-import path does.
    const family = familyOf(fileRel);
    if (family === 'python') { const viaReExport = pyReExportResolve(fileRel, name); if (viaReExport) return viaReExport; }
    else if (family === 'js') { const viaReExport = resolveReExport(fileRel, name); if (viaReExport) return viaReExport; }
    return null;
  };

  const reqNamed = /(?:const|let|var)\s*\{([^}]*)\}\s*=\s*require\(\s*['"]([^'"]+)['"]\s*\)/g;
  const reqDefault = /(?:const|let|var)\s+([\w$]+)\s*=\s*require\(\s*['"]([^'"]+)['"]\s*\)/g;
  const esNamed = /import\s+(?:[\w$]+\s*,\s*)?\{([^}]*)\}\s*from\s*['"]([^'"]+)['"]/g;
  const esStar = /import\s+\*\s+as\s+([\w$]+)\s+from\s*['"]([^'"]+)['"]/g;
  const esDefault = /import\s+([\w$]+)\s*(?:,\s*\{[^}]*\})?\s+from\s*['"]([^'"]+)['"]/g;
  const esSide = /import\s+['"]([^'"]+)['"]/g;
  // Python (line-oriented, `m` flag): `from [.]*MODULE import NAMES` and `import MODULE [as A][, ...]`.
  const pyFrom = /^[ \t]*from\s+(\.*)([\w.]*)\s+import\s+(.+)$/gm;
  const pyImport = /^[ \t]*import\s+([\w][\w.]*(?:\s+as\s+\w+)?(?:\s*,\s*[\w][\w.]*(?:\s+as\s+\w+)?)*)/gm;
  // C++ `#include "path"` — quoted form only (see resolveInclude). Line-anchored so an `#include`
  // written inside a macro body or a raw string can't bind.
  const cppInclude = /^[ \t]*#[ \t]*include[ \t]*"([^"]+)"/gm;

  /**
   * Bind one file's imports: precise local-name aliases (amap), namespace/default module
   * bindings for member access (nsmap), class aliases for instanceof/static refs (classmap),
   * and the coarse import edges ([from, to] id pairs, in source order). The caller owns cache
   * replay/record; `edges` here is what the extractor's binding loop pushed into importEdges.
   * finding #17: also returns `deps` — every file this bind CONSULTED (resolved targets of every
   * import form, ns targets included because deriveFileEdges later resolves members against
   * their live symbol tables, plus every file VISITED by the re-export walks, dead ends
   * included) — and `bindCand`, the ORIGINAL imported names. Together they are the name-delta
   * replay rule's per-file inputs.
   */
  function bindFileImports({ fAbs, r, isPy, isCpp, text, aId, defaultExportByFile, kindById }) {
    const amap = new Map(), nsmap = new Map(), classmap = new Map(), external = new Set(), namespace = new Set(), edges = [];
    const deps = new Set(), bindCand = new Set();
    // T3.1 (ENG-31): the file's evidence for the cross-file bare-name fallback (edge-derive).
    // open: name -> what an unresolvable specifier names (`@/lib/sum` -> sum), so a definition in a
    // file of that name stays reachable; broken: names an import binds from a resolved file that
    // does not define them (never a fallback); stars/starHints: star-import targets (resolved file,
    // or what an unresolvable module names).
    const open = new Map(), broken = new Set(), stars = new Set(), starHints = new Set();
    const internalSpec = (spec) => spec.startsWith('.') || spec.startsWith('/') || /^[@~]\//.test(spec);
    // Record-and-return: every resolved target joins `deps` (finding #17's bindDeps). The name is
    // free to be anything — the extractor's fallback no longer targets closure-locals (the `dep`
    // cycle incident, closed by the WS-D-review guard in extract-symbols.mjs); `addDep` stays
    // because a verb names an action better than the noun did.
    const addDep = (t) => { if (t) deps.add(t); return t; };
    let m;
    const addNamed = (namesStr, spec) => {
      const target = addDep(resolveImport(fAbs, spec));
      if (!target) {
        const internal = internalSpec(spec), hint = internal ? specHint(spec) : null;
        for (const part of namesStr.split(',')) {
          const segments = part.trim().split(/\s+as\s+/), local = segments.at(-1)?.trim();
          if (!local) continue;
          if (!internal) external.add(local);
          else if (hint) open.set(local, hint);
        }
        return;
      }
      // A named import FROM a .json target (`import { version } from './package.json'`, TS
      // resolveJsonModule) has no symbol nodes to bind to — a JSON file is file-level in the map.
      // Emit the coarse module edge so the file dependency survives instead of vanishing.
      if (target.endsWith('.json')) { if (aId) edges.push([aId, target + ':<module>']); return; }
      for (const part of namesStr.split(',')) {
        const seg = part.trim().split(/\s+as\s+/);
        const orig = seg[0].trim(), local = seg[seg.length - 1].trim();
        if (!orig) continue;
        bindCand.add(orig);
        const symId = target + ':' + orig;
        // Direct symbol in the target, else follow a renamed re-export chain (`export {orig as …} from`).
        const resolved = nodeIdSet.has(symId) ? symId : resolveReExport(target, orig, undefined, addDep);
        if (resolved) { amap.set(local, resolved); if (aId && aId !== resolved) edges.push([aId, resolved]); }
        else if (local) broken.add(local);
      }
    };
    // Python `from [.]*MOD import a, b as c`: each name is EITHER a submodule of MOD (-> module object,
    // member-access binding) OR a symbol defined in MOD's file (-> precise alias, like addNamed). The
    // coarse "imports this module" edge lands on the target's <module> node.
    const addPyFrom = (level, dotted, namesStr) => {
      const pkgFile = addDep(resolvePyModule(fAbs, level, dotted));
      const hint = dotted ? specHint(dotted, '.') : null;
      for (const part of namesStr.replace(/[()]/g, '').split(',')) {
        const seg = part.trim().split(/\s+as\s+/);
        const orig = (seg[0] || '').trim(), local = (seg[seg.length - 1] || '').trim();
        if (orig === '*') { if (pkgFile) stars.add(pkgFile); else if (hint) starHints.add(hint); continue; }
        if (!orig) continue;
        bindCand.add(orig);
        const sub = addDep(resolvePyModule(fAbs, level, dotted ? dotted + '.' + orig : orig));
        if (sub && sub !== pkgFile) { nsmap.set(local, sub); if (aId) edges.push([aId, sub + ':<module>']); continue; }
        if (pkgFile) {
          const symId = pkgFile + ':' + orig;
          const resolvedSym = nodeIdSet.has(symId) ? symId : pyReExportResolve(pkgFile, orig, 0, addDep); // Spec Q2
          if (resolvedSym) {
            amap.set(local, resolvedSym); // Spec Q3: an explicit import binds bare calls, boundary or not
            const origin = pyImportOrigin(r); // Spec Q4: the SITE (module scope) owns the import edge
            if (origin && origin !== resolvedSym) edges.push([origin, resolvedSym]);
          } else if (local) broken.add(local);
        } else if (level === 0 && dotted && !inRepoPyRoot(dotted)) external.add(local); // a third-party module (pallets_sphinx_themes)
        else if (local && hint) open.set(local, hint);
      }
    };
    // Python `import a.b [as c], d`: bind a usable local name -> module object for member access. A
    // dotted path with no alias binds Python's FIRST segment (`a` of `a.b.c`), which member-resolution
    // can't key on, so it gets only the coarse module edge — no false member binding.
    const addPyImports = (namesStr) => {
      for (const part of namesStr.split(',')) {
        const seg = part.trim().split(/\s+as\s+/);
        const dotted = (seg[0] || '').trim(); if (!dotted) continue;
        const alias = seg.length > 1 ? seg[1].trim() : null;
        const t = addDep(resolvePyModule(fAbs, 0, dotted)); if (!t) continue;
        const local = alias || (dotted.includes('.') ? null : dotted);
        if (local) nsmap.set(local, t);
        if (aId) edges.push([aId, t + ':<module>']);
      }
    };
    // Namespace (`import * as X`) / default (`import X from` / `const X = require`): X is the imported
    // MODULE OBJECT. Record X -> target file so `X.member(...)` resolves to target:member in
    // deriveFileEdges; for a default import also alias X -> the target's default export (≈ anchor) so
    // `new X()` / `X()` resolve. The COARSE "imports this module" edge lands on the target's <module>
    // node (created on demand below), NOT on its anchor symbol — member-access now produces the precise
    // per-symbol edges, so attributing the coarse edge to one symbol only pollutes its dependents.
    const addModuleBinding = (local, spec, isDefault) => {
      const t = addDep(resolveImport(fAbs, spec));
      if (!t) {
        if (local && !internalSpec(spec)) external.add(local);
        else if (local && specHint(spec)) open.set(local, specHint(spec));
        return;
      }
      if (local) nsmap.set(local, t);
      // A default import binds the target's default export: attribute to its single owning symbol when
      // there is one (class/fn AxiosError), else the module object (object-default barrel -> <module>).
      // A namespace import (`import * as X`) is always the module object.
      // Alias the default import ONLY to a detected single-symbol default (class/fn/identifier). NO anchor
      // fallback: for an object-literal or anonymous default the anchor is a DIFFERENT symbol, so aliasing
      // to it made a bare `utils` reference fabricate a call to utils.js's largest symbol (e.g. merge).
      const defSym = isDefault ? defaultExportByFile.get(t) : null;
      if (isDefault && local && defSym && !amap.has(local) && aId !== defSym) amap.set(local, defSym);
      if (isDefault && local && defSym && kindById.get(defSym) === 'class') classmap.set(local, defSym); // X.static()/instanceof X -> ref to class
      const edgeTarget = defSym || (t + ':<module>');
      if (aId && aId !== edgeTarget) edges.push([aId, edgeTarget]);
    };
    const addSide = (spec) => { const t = addDep(resolveImport(fAbs, spec)); if (!t) return; if (aId) edges.push([aId, t + ':<module>']); };
    if (isCpp) {
      // A header contributes NAMES, not a module object: C++ has no import alias to bind, so the
      // edge is the file-level "includes this header" dependency — the same coarse `<module>`
      // edge a JS side-effect import gets. Bare-name resolution (edge-derive) then wires the calls
      // those names stand for, which is exactly how the header/implementation split maps.
      const cppText = maskedOnce(r, 'cppinc', text); // comments blanked, string VALUES kept: the path is inside the quotes
      cppInclude.lastIndex = 0;
      while ((m = cppInclude.exec(cppText))) {
        const t = addDep(resolveInclude(fAbs, m[1]));
        if (t && aId) edges.push([aId, t + ':<module>']);
      }
    } else if (isPy) {
      const pyText = maskedOnce(r, 'py', text); // don't bind imports that live in a docstring/comment
      while ((m = pyFrom.exec(pyText))) addPyFrom(m[1].length, m[2], m[3]);
      while ((m = pyImport.exec(pyText))) addPyImports(m[1]);
    } else {
      while ((m = reqNamed.exec(text))) addNamed(m[1], m[2]);
      while ((m = esNamed.exec(text))) addNamed(m[1], m[2]);
      while ((m = reqDefault.exec(text))) addModuleBinding(m[1], m[2], true);
      while ((m = esStar.exec(text))) { addModuleBinding(m[1], m[2], false); namespace.add(m[1]); }
      while ((m = esDefault.exec(text))) addModuleBinding(m[1], m[2], true);
      while ((m = esSide.exec(text))) addSide(m[1]);
    }
    const evidence = (open.size || broken.size || stars.size || starHints.size)
      ? { open: [...open], broken: [...broken], stars: [...stars], starHints: [...starHints] } : null;
    return { amap, nsmap, classmap, external, namespace, edges, deps, bindCand, evidence };
  }

  return {
    resolveImport, resolvePyModule, resolveInclude,
    reExportByFile, starReExportByFile, scanJsReExports, loadJsReExports, resolveReExport,
    pyReExportResolve, pyReExportTableOf, resolveFileMember, bindFileImports,
  };
}
