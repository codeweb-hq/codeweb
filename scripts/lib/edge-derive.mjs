// codeweb per-file edge derivation (finding #40, WS-H T-40.1) — the call/ref/inherit precision
// gate lifted OUT of the extractor orchestrator into a pure factory, import-resolve.mjs's proven
// template (explicit injected ctx, zero module-global state, body moved verbatim). Leaf module:
// imports only pure siblings (lang-rules/graph-ops/enclosing, each themselves node:path-only), so
// the orchestrator importing it introduces no cycle. Behavior is byte-identical to the old inline
// function — pinned by tests/edge-derive.test.mjs (seam) + IE-EQUIVALENCE + the P1 self-map cmp.
//
// Free-variable audit re-derived against the CURRENT engine (post WS-B/C/D), NOT the spec-time
// table: lib-local imports of pure modules — KEYWORDS, parseSignature (lang-rules), isTestFile
// (graph-ops), buildInnermostIndex (enclosing); injected ctx — byName, pkgOf, roleFor (#10's ref
// role-gate), resolveFileMember (import-resolve method), closureLocalIds (WS-D-review magnet fix),
// legacyFallback (orchestrator keeps the env read). idFile is DEFINED here and imported back by the
// orchestrator (one truth for the id->file split). #17's per-file `cand` collection and return
// field move WITH the body; #19 edge interning + #17 delta/dirty-label logic stay orchestration.

import { BUILTINS, KEYWORDS, parseSignature } from './lang-rules.mjs';
import { langOfPath } from './languages.mjs';
import { isTestFile } from './graph-ops.mjs';
import { buildInnermostIndex } from './enclosing.mjs';
import { importCandidates } from './import-resolve.mjs'; // finding #11: the ONE entry-candidate list (pub walk shares it)
import { scanStaticUsages } from './static-usages.mjs';
import { createLexicalBindings } from './lexical-bindings.mjs';
import { DIAGNOSTIC_CAP, indexEntry } from './analysis-completeness.mjs';

// Derive the file path from a node id (`<file>:<label>`); ids use '/' in paths and ':' only as the
// label separator, so the last ':' splits them. (One truth — the orchestrator imports this back.)
export const idFile = (id) => id.slice(0, id.lastIndexOf(':'));

// ---- T3.1 (ENG-31, ENG-03): evidence for the cross-file bare-name fallback ---------------------
// A bare name reaches another file's definition only when the calling file says why it can: an
// import naming the definition's file, a star/glob import of that file, or the language's package
// visibility (languages.mjs `bareScope`). These helpers read node ids and paths only, so a verdict
// never depends on another file's text (cache soundness: the per-file edge cache keys on its own
// content plus the symbol landscape).
const labelOf = (id) => id.slice(id.lastIndexOf(':') + 1).replace(/@\d+$/, '');
const ownerOf = (id) => { const l = labelOf(id), i = l.lastIndexOf('.'); return i === -1 ? null : l.slice(0, i); };
const dirOf = (f) => (f.includes('/') ? f.slice(0, f.lastIndexOf('/')) : '');
const dirEndsWith = (dir, suffix) => dir === suffix || dir.endsWith('/' + suffix);
// Every directory of a path plus its file stem: the names an import specifier can use for it.
const segmentMemo = new Map();
function pathSegments(f) {
  let s = segmentMemo.get(f);
  if (!s) {
    const parts = f.split('/');
    const file = parts.pop();
    s = new Set([...parts, file.replace(/\.[^.]*$/, '').replace(/\.d$/, '')]);
    if (segmentMemo.size > 50000) segmentMemo.clear();
    segmentMemo.set(f, s);
  }
  return s;
}
const RUST_EXTERNAL_ROOTS = new Set(['std', 'core', 'alloc']);
const RUST_RELATIVE = new Set(['crate', 'super', 'self']);
// Rust `use` declarations: name -> Set(the path segment before it), plus the segments globbed by
// `path::*`. `use a::b::{c, d::e as f, *};` and multi-line groups are expanded. A path rooted at
// std/core/alloc never names a repo definition.
function rustUses(code) {
  const names = new Map(), globs = new Set();
  const expand = (str, prefix) => {
    const brace = str.indexOf('{');
    if (brace !== -1) {
      const head = str.slice(0, brace).split('::').filter(Boolean);
      let depth = 0, start = brace + 1;
      const parts = [];
      for (let i = brace; i < str.length; i++) {
        if (str[i] === '{') depth++;
        else if (str[i] === '}') { depth--; if (depth === 0) { parts.push(str.slice(start, i)); break; } }
        else if (str[i] === ',' && depth === 1) { parts.push(str.slice(start, i)); start = i + 1; }
      }
      for (const part of parts) if (part) expand(part, [...prefix, ...head]);
      return;
    }
    const segs = [...prefix, ...str.split(/\s+as\s+/)[0].split('::').filter(Boolean)];
    if (!segs.length || RUST_EXTERNAL_ROOTS.has(segs[0].replace(/^::/, ''))) return;
    const name = segs.pop();
    const prev = segs.length ? segs[segs.length - 1] : 'crate';
    if (name === '*') { globs.add(prev); return; }
    if (name === 'self') return;
    if (!names.has(name)) names.set(name, new Set());
    names.get(name).add(prev);
  };
  // Drop whitespace but keep ` as ` renames: mark them first, so a name that merely contains "as"
  // (fast_path, CaseMode) is never split.
  for (const m of code.matchAll(/\buse\s+([^;]+);/g)) expand(m[1].replace(/\s+as\s+/g, '\u0000').replace(/\s+/g, '').replace(/\u0000/g, ' as '), []);
  return { names, globs };
}
// Java/Kotlin imports: `import a.b.Name;`, `import a.b.*;`, `import static a.b.C.m;`,
// `import static a.b.C.*;` (Kotlin: no semicolon, optional `as`).
function jvmImports(code) {
  const out = [];
  for (const m of code.matchAll(/^[ \t]*import\s+(static\s+)?([A-Za-z_][\w.]*?)(\.\*)?\s*(?:as\s+\w+\s*)?;?[ \t]*$/gm)) {
    const segs = m[2].split('.');
    if (m[1]) { // static: the member's owner is the last segment of the class path
      if (m[3]) out.push({ dir: segs.slice(0, -1).join('/'), owner: segs.at(-1), name: '*' });
      else if (segs.length >= 2) out.push({ dir: segs.slice(0, -2).join('/'), owner: segs.at(-2), name: segs.at(-1) });
    } else if (m[3]) out.push({ dir: segs.join('/'), owner: null, name: '*' });
    else out.push({ dir: segs.slice(0, -1).join('/'), owner: null, name: segs.at(-1) });
  }
  return out;
}

/**
 * Factory over the injected resolution context. `deriveFileEdges` derives ONE file's edges
 * (call/ref/inherit), from-side = its own symbols or its <module> node; pure w.r.t. the file,
 * returns {edges, hasModule, ambiguous, short, cand}. The precision gate (alias > same-file >
 * unique-in-package, drop-ambiguous) is unchanged — only the plumbing moved so it is cacheable
 * per file (orchestrator) and callable in-process (tests + the in-process hook).
 */
export function createEdgeDeriver(ctx) {
  const { byName, pkgOf, crateOf, roleFor, resolveFileMember, closureLocalIds, legacyFallback, kindById } = ctx;

  function deriveFileEdges(r, lines, ranges, aliasMap, nsAliasMap, classAliasMap, externalBindings, namespaceOnly, evidence) {
    const usages = scanStaticUsages(lines.join('\n'), r);
    lines = usages.code.split('\n');
    const local = []; const localSet = new Set();
    const analysis = { count: 0, diagnostics: [], file: r, index: [] };
    const diagnose = (code, line, name) => {
      analysis.count++;
      const evidence = (lines[line - 1] || '').trim().slice(0, 160);
      analysis.index.push(indexEntry(code, line, evidence));
      if (analysis.diagnostics.length < DIAGNOSTIC_CAP) analysis.diagnostics.push({ code, file: r, line, column: Math.max(1, (lines[line - 1] || '').indexOf(name) + 1), evidence });
    };
    let hasModule = false, ambiguous = 0, shortDropped = 0, unresolved = 0;
    const lang = langOfPath(r);
    const isPy = lang?.id === 'python';
    const isJs = lang?.family === 'js';
    // T3.1 (ENG-03): a declaration file declares; its signature lines are not calls.
    const isDts = /\.d\.[cm]?ts$/.test(r);
    const isRust = lang?.id === 'rust';
    const builtins = (lang && BUILTINS[lang.id]) || null;
    // T3.1: the calling file's own evidence. JS/Python come from the import bind (they need the
    // specifier's resolution); Rust and the JVM languages read their `use`/`import` lines here.
    const evOpen = new Map(evidence?.open || []), evBroken = new Set(evidence?.broken || []);
    const evStars = evidence?.stars || [], evStarHints = evidence?.starHints || [];
    const rust = isRust ? rustUses(lines.join('\n')) : null;
    const jvm = lang?.bareScope === 'namespace' ? jvmImports(lines.join('\n')) : null;
    // Go dot-imports (`import . "mod/internal/util"`) put another package's names in scope.
    const goDotImports = lang?.id === 'go' ? [...lines.join('\n').matchAll(/^[ \t]*(?:import[ \t]+)?\.[ \t]+"([^"]+)"/gm)].map((m) => m[1]) : null;
    // A package's tests and examples name their own crate (`use grep_matcher::Matcher`): that root
    // means `crate`, as Cargo's [lib]/[package] name says.
    const ownCrate = isRust ? crateOf?.(pkgOf(r)) ?? null : null;
    const rustSegOk = (seg, d) => RUST_RELATIVE.has(seg) || seg === ownCrate || ownerOf(d) === seg || pathSegments(idFile(d)).has(seg);
    // Is another file's definition `d` visible to this bare (or `qualifier::`-qualified) name?
    const visibleHere = (name, d, qualifier, callerOwner) => {
      const f = idFile(d);
      // A Rust `Q::name` or a Python dotted base `pkg.mod.Name` names its scope: the definition
      // must sit in a file or owner of that name — same file included (a nested `class View` in
      // another test is not `flask.views.View`).
      if (qualifier && isRust) return qualifier === 'Self' ? ownerOf(d) === callerOwner : rustSegOk(qualifier, d);
      if (qualifier && isPy) return ownerOf(d) === qualifier || pathSegments(f).has(qualifier);
      if (f === r) return true;
      if (isRust) {
        if ([...(rust.names.get(name) || [])].some((seg) => rustSegOk(seg, d))) return true;
        return [...rust.globs].some((seg) => rustSegOk(seg, d));
      }
      switch (lang?.bareScope) {
        case 'package': {
          const dir = dirOf(f);
          return dir === dirOf(r) || (!!dir && goDotImports.some((p2) => p2 === dir || p2.endsWith('/' + dir)));
        }
        case 'namespace': {
          const dir = dirOf(f);
          if (dir === dirOf(r)) return true;
          const owner = ownerOf(d);
          return jvm.some((im) => dirEndsWith(dir, im.dir) && (im.owner
            ? owner === im.owner && (im.name === '*' || im.name === name)
            : !owner && (im.name === '*' || im.name === name)));
        }
        case 'module': {
          if (nsAliasMap?.get(name) === f) return true; // `import x from './x'` binds x to that file
          const hint = evOpen.get(name);
          if (hint && pathSegments(f).has(hint)) return true;
          if (evStars.some((s2) => s2 === f || (s2.endsWith('/__init__.py') && f.startsWith(dirOf(s2) + '/')))) return true;
          return evStarHints.some((h) => pathSegments(f).has(h));
        }
        default: return true; // 'global': any file of the caller's package
      }
    };
    // An owner-qualified method in another file is reachable only through a qualifier naming its
    // owner (`Type::m()`), the same owner's implicit receiver, or a Java/Kotlin static import.
    const methodReachable = (name, d, qualifier, callerOwner) => {
      const owner = ownerOf(d);
      if (!owner || idFile(d) === r) return true;
      if (qualifier) return qualifier === owner || (qualifier === 'Self' && owner === callerOwner);
      if (lang?.implicitReceiver && owner === callerOwner) return true;
      return !!jvm?.some((im) => im.owner === owner && (im.name === '*' || im.name === name) && dirEndsWith(dirOf(idFile(d)), im.dir));
    };
    const lexical = isJs ? createLexicalBindings(usages.code, ranges) : null;
    const atLine = (line, column = 0) => lexical ? lexical.starts[line - 1] + column : 0;
    for (const d of lexical?.diagnostics || []) diagnose(d.code, d.line, '');
    // finding #17 (T-17.1): the file's CANDIDATE name set — every name reaching addEdge, recorded
    // after the KEYWORDS return and BEFORE the aliased/byName gate, so alias locals, decl-line
    // self-captures, and names that resolved to NOTHING this run are all included (an unresolvable
    // name is exactly what a later-added symbol turns into an edge). Qualified-name scans
    // (csBase/pyBases) contribute what addEdge receives — the split tail. Collected from the SAME
    // masked lines the edges derive from, so cand and edges cannot skew across mask versions.
    const cand = new Set();
    // finding #21 (T-21.1): innermost-range-per-line precompute — the old per-call linear scan over
    // ALL ranges made big generated/hub files quadratic (8k-fn file: addEdge 50.8 % self). One
    // O(lines + R log R) sweep at entry; lookup O(1); property-pinned identical (incl. the
    // duplicate-start tie-break) in tests/enclosing-index.test.mjs. Zero behavior change —
    // addEdge/addResolved consume the same winning range objects.
    const innermost = buildInnermostIndex(ranges, lines.length);
    const enclosing = (lineNo) => (lineNo <= lines.length && innermost[lineNo]) || null;
    // Round 2, finding #10 (T-10.2/T-10.4): declaration START lines + per-range signature tokens.
    // refRe never scans a decl line (24% of self-map ref edges were fabricated there — `function
    // metrics(g) {` emitted a ref from metrics to a test file's global g), and every identifier
    // token in a range's signature becomes a SHADOW set for the fallback path: a bare use under a
    // binding IS the binding (a call through a param invokes the param's value, never the global).
    // sig.raw over-collects (destructure keys, default-value exprs, TS annotations) — that only
    // suppresses fallback edges, precision-safe by construction. Multi-line signatures: when the
    // param list opened at/after the name doesn't balance on the decl line, continuation lines keep
    // the refRe skip AND sweep their tokens until the cumulative paren balance closes. Local maps
    // only — `ranges` objects also live in the scan cache and must not grow non-JSON state.
    const startLines = new Set(ranges.map((rg) => rg.start));
    const paramsOf = new Map(); // range -> Set(identifier tokens in its signature)
    const valueParamsOf = new Map(); // binding names, excluding default-value/type expressions
    const sweepInto = (set, s) => { for (const t of s.match(/[A-Za-z_$][\w$]*/g) || []) set.add(t); };
    // Unbalanced paren depth of `name`'s param list on its decl line (0 = balanced or no list).
    const sigSpill = (ln, name, set) => {
      const at = ln.indexOf(name);
      if (at === -1) return 0;
      const open = ln.indexOf('(', at + name.length);
      if (open === -1) return 0;
      let depth = 0;
      for (let k = open; k < ln.length; k++) {
        if (ln[k] === '(') depth++;
        else if (ln[k] === ')') { depth--; if (depth <= 0) return 0; }
      }
      sweepInto(set, ln.slice(open + 1)); // spilled: parseSignature returned null, sweep the tail
      return depth;
    };
    for (const rg of ranges) {
      const set = new Set();
      const sig = parseSignature(lines[rg.start - 1] || '', rg.name, isPy);
      if (sig) sweepInto(set, sig.raw);
      const bound = sig ? new Set(sig.params) : set;
      if (sig && /^[\s]*[\[{]/.test(sig.raw)) sweepInto(bound, sig.raw.split('=')[0]);
      if (!sig) {
        const arrow = /\b(?:const|let|var)\s+[A-Za-z_$][\w$]*\s*=\s*(?:async\s+)?([A-Za-z_$][\w$]*)\s*=>/.exec(lines[rg.start - 1] || '');
        if (arrow) bound.add(arrow[1]);
      }
      paramsOf.set(rg, set);
      valueParamsOf.set(rg, bound);
    }
    // Round 2, finding #12: every declaration start line per NAME. addEdge skips a match whose name
    // has a declaration starting on that line — a getter/setter pair or an overload impl line used to
    // be scanned as a CALL with the class as scope (`Widget -> Widget.value` phantom callers, hiding
    // accessors from deadcode). Generalizes the old own-start-line guard (caller.name === name at
    // caller.start), which this strictly subsumes. addEdge ONLY — addResolved stays untouched so an
    // ns-alias member call ON a decl line still edges; and the guard keys on the matched NAME, so the
    // setter's normalize(v) call on its own decl line still edges from the @line id.
    const declStarts = new Map(); // name -> Set(1-based start lines)
    for (const rg of ranges) { let s = declStarts.get(rg.name); if (!s) declStarts.set(rg.name, s = new Set()); s.add(rg.start); }
    const sameFileByName = new Map(ranges.map((rg) => [rg.name, rg.id]));
    const lexicalByName = new Map(), parentOf = new Map(), scopes = [];
    for (const rg of [...ranges].sort((a, b) => a.start - b.start || b.end - a.end)) {
      while (scopes.length && (scopes.at(-1).end < rg.end || scopes.at(-1).start === rg.start)) scopes.pop();
      parentOf.set(rg, scopes.at(-1) || null); scopes.push(rg);
      if (['function', 'method', 'class'].includes(rg.kind)) {
        if (!lexicalByName.has(rg.name)) lexicalByName.set(rg.name, []);
        lexicalByName.get(rg.name).push(rg);
      }
    }
    const bindingsByScope = new Map();
    const bindLocal = (name, lineIdx) => {
      if ((lexicalByName.get(name) || []).some(rg => rg.start === lineIdx + 1)) return;
      if ((aliasMap?.has(name) || nsAliasMap?.has(name)) && /=\s*require\s*\(/.test(lines[lineIdx])) return;
      const owner = enclosing(lineIdx + 1);
      if (!bindingsByScope.has(owner)) bindingsByScope.set(owner, new Set());
      bindingsByScope.get(owner).add(name);
    };
    if (isPy) for (let i = 0; i < lines.length; i++) {
      for (const match of lines[i].matchAll(/^[\t ]*([A-Za-z_]\w*)\s*(?::[\w.[\],| \t]+)?\s*=(?!=)/g)) bindLocal(match[1], i);
    }
    const sameFileClasses = new Map(ranges.filter((rg) => rg.kind === 'class').map((rg) => [rg.name, rg.id]));
    // The CLASS node a name refers to (imported class alias OR a same-file class) — for ref edges from
    // `instanceof X` and `X.staticMethod()`. Null for non-classes (an object alias like `utils`).
    const classOf = (name) => (classAliasMap && classAliasMap.get(name)) || sameFileClasses.get(name) || null;
    const localDeclarationAt = (name, line, offset = atLine(line)) => {
      const ancestors = []; for (let scope = enclosing(line); scope; scope = parentOf.get(scope)) ancestors.push(scope);
      const candidates = (lexicalByName.get(name) || []).filter(rg => {
        if (parentOf.get(rg) && !ancestors.includes(parentOf.get(rg))) return false;
        if (!lexical) return true;
        const declaration = atLine(rg.start, Math.max(0, (lines[rg.start - 1] || '').indexOf(rg.name)));
        const scope = lexical.scopeAt(declaration);
        return scope.start <= offset && scope.end >= offset;
      });
      let nearest = Infinity;
      for (const rg of candidates) nearest = Math.min(nearest, parentOf.get(rg) ? ancestors.indexOf(parentOf.get(rg)) : ancestors.length);
      const chosen = candidates.filter(rg => (parentOf.get(rg) ? ancestors.indexOf(parentOf.get(rg)) : ancestors.length) === nearest);
      return chosen.length === 1 ? chosen[0].id : chosen.length > 1 && chosen.every(rg => rg.kind === 'function') ? chosen.at(-1).id : null;
    };
    const parameterAt = (name, line) => {
      for (let scope = enclosing(line); scope; scope = parentOf.get(scope)) if (valueParamsOf.get(scope)?.has(name)) return true;
      return false;
    };
    const bindingAt = (name, offset) => {
      const binding = lexical?.bindingAt(name, offset);
      // A resolved require declaration is import evidence, not an unrelated local shadow.
      return binding?.reference === 'require' && (aliasMap?.has(name) || nsAliasMap?.has(name)) ? null : binding;
    };
    const memberTarget = (name, member) => nsAliasMap?.has(name)
      ? resolveFileMember(nsAliasMap.get(name), member, { exportsOnly: namespaceOnly?.has(name) ?? false }) : null;
    const knownTarget = (name, offset, seen = new Set()) => {
      if (seen.has(name) || seen.size > 16) return null;
      const [root, member, ...rest] = name.split('.');
      const line = lexical?.lineAt(offset) || 1;
      if (parameterAt(root, line) || externalBindings?.has(root)) return null;
      const binding = bindingAt(root, offset);
      if (binding) {
        if (member || !binding.alias || offset <= binding.init) return null;
        const next = new Set(seen); next.add(name);
        return knownTarget(binding.alias, binding.init, next);
      }
      if (rest.length) return null;
      if (member) return memberTarget(root, member);
      return localDeclarationAt(root, line, offset) || aliasMap?.get(root) || null;
    };
    const addEdge = (lineIdx, name, kind = 'call', column = 0, qualifier = null) => {
      if (KEYWORDS.has(name)) return;
      cand.add(name); // finding #17: pre-gate — see the declaration above
      if (usages.expressionBindings.some(binding => binding.name === name && lineIdx + 1 >= binding.start && lineIdx + 1 <= binding.end)) return;
      const offset = atLine(lineIdx + 1, column);
      if (['call','ref'].includes(kind) && parameterAt(name, lineIdx + 1)) return;
      const binding = bindingAt(name, offset);
      if (binding) {
        const target = knownTarget(name, offset);
        if (target) addResolved(lineIdx, target, kind);
        else if (kind === 'call' && binding.reference && !externalBindings?.has(binding.reference.split('.')[0]) &&
          (byName.has(binding.reference) || aliasMap?.has(binding.reference) || lexical.bindingAt(binding.reference, binding.init)))
          diagnose('unsupported-callable-alias', lineIdx + 1, name);
        return;
      }
      const aliased = aliasMap && aliasMap.get(name);
      if (!aliased && !byName.has(name)) return;
      if (kind === 'call') {
        for (let scope = enclosing(lineIdx + 1); scope; scope = parentOf.get(scope)) {
          if (bindingsByScope.get(scope)?.has(name)) return;
        }
        if (bindingsByScope.get(null)?.has(name)) return;
      }
      if (kind === 'ref') {
        for (let scope = enclosing(lineIdx + 1); scope; scope = parentOf.get(scope)) {
          if (valueParamsOf.get(scope)?.has(name) || bindingsByScope.get(scope)?.has(name)) return;
        }
        if (bindingsByScope.get(null)?.has(name)) return;
      }
      if (externalBindings?.has(name)) {
        const local = localDeclarationAt(name, lineIdx + 1);
        if (local) addResolved(lineIdx, local, kind);
        return; // explicit external import is not an ambiguous repository call
      }
      if (declStarts.get(name)?.has(lineIdx + 1)) return; // any same-named declaration line — finding #12 (subsumes the old own-definition guard)
      const caller = enclosing(lineIdx + 1);
      let callerId;
      if (caller) callerId = caller.id;
      else { callerId = r + ':<module>'; hasModule = true; } // module/top-level scope
      // A dotted Python base names a module attribute, never a same-named local or import alias.
      let calleeId = qualifier && isPy ? null : aliased || localDeclarationAt(name, lineIdx + 1, offset);
      if (!calleeId) {
        if (isJs && lexicalByName.has(name)) { diagnose('unresolved-lexical-call', lineIdx + 1, name); return; }
        if (kind === 'call' || kind === 'ref') {
          // finding #10 (T-10.4): PARAM SHADOW — a bare name token-bound by the signature of ANY
          // enclosing range never reaches the fallback (alias/same-file resolution already missed;
          // this is shadowing semantics, per BINDING, not per name-per-file — a sibling without the
          // param keeps its edge). Kills the body-use half of the parameter-magnet class.
          const lineNo = lineIdx + 1;
          for (const rg of ranges) {
            if (lineNo >= rg.start && lineNo <= rg.end && paramsOf.get(rg).has(name)) { ambiguous++; return; }
          }
          // finding #10 (T-10.4): >=3-CHAR GUARD — 1-2-char bare names are the measured magnet
          // class (234 self-map ref edges into 8 one-letter test/bench symbols) and had ZERO
          // legitimate cross-file bare-fallback in-edges on any measured corpus (the 4 short
          // product symbols all resolve same-file; Ruby's cross-file bare reach is method-gated
          // below). NOT silent: counted in `shortDropped`, surfaced in the banner as
          // "(N short-name)" — a future real 1-2-char cross-file symbol shows up there, and the
          // guard is revisited only on that evidence.
          if (name.length < 3) { ambiguous++; shortDropped++; return; }
        }
        // package-scoped unique-name fallback: resolve only within the caller's package (imports
        // handle legitimate cross-package calls; cross-package bare-name matches are collisions)
        // and within the caller's language family (ENG-03: Java never calls into C or Rust by name).
        const defs = byName.get(name) || [];
        const pkg = pkgOf(r);
        const fam = lang?.callFamily;
        let inPkg = defs.filter((d) => pkgOf(idFile(d)) === pkg && langOfPath(idFile(d))?.callFamily === fam);
        // #14, generalized to every language by T3.1: a bare name can NEVER legitimately reach
        // another file's owner-qualified METHOD (a method needs a receiver) — that attribution
        // belongs to the dispatch tier, which has the receiver evidence. Without this, `helper(1)`
        // in class A wired to B.helper across files on a name coincidence.
        const callerOwner = ownerOf(callerId) ?? (caller && /^(?:class|struct|interface|trait|enum|record|module)$/.test(caller.kind) ? labelOf(callerId) : null);
        inPkg = inPkg.filter((d) => methodReachable(name, d, qualifier, callerOwner));
        // WS-D review — closure-local magnet: a bare name in ANOTHER file can never lexically reach
        // a symbol nested inside a function body (see closureLocalIds above; the `dep` CI incident).
        // Same-file defs stay eligible (belt — sameFileByName resolves them before this point).
        inPkg = inPkg.filter((d) => idFile(d) === r || !closureLocalIds.has(d));
        // T3.1 (ENG-31): only definitions the calling file has evidence for. A name bound by an
        // import whose resolved target does not define it is a broken import: never a fallback.
        // Without evidence the call is left unwired and diagnosed — unless it is a language
        // builtin, or carries an explicit `qualifier::` that names something outside the repo.
        if (inPkg.length && !legacyFallback) {
          const broken = evBroken.has(name);
          const visible = broken ? [] : inPkg.filter((d) => visibleHere(name, d, qualifier, callerOwner));
          if (!visible.length) {
            unresolved++;
            if (kind === 'call' && !qualifier && (broken || !builtins?.has(name))) diagnose(broken ? 'unresolved-import' : 'unresolved-identifier', lineIdx + 1, name);
            return;
          }
          inPkg = visible;
        }
        if (inPkg.length === 1) {
          // finding #10 (T-10.3): ROLE-GATE the unique-global fallback for ref kinds — product
          // never ref-resolves into test/bench/fixture code. REJECT-form, not filter-form: a name
          // with one product def among several defs stays an ambiguous DROP (filter-form would
          // fabricate a product->product edge from the collision — byName['rel'] on the self-map
          // is exactly that trap). Mirror of the test->product relabel below, which is BY
          // CONSTRUCTION one-directional: test/bench->product edges become kind `test` and power
          // testIn/coverage — never gate that direction. Role truth is roleFor (rules overrides +
          // roleOf), the same truth stamped on nodes.
          if (kind === 'ref' && roleFor(r) === 'product' && roleFor(idFile(inPkg[0])) !== 'product') { ambiguous++; return; }
          calleeId = inPkg[0];
        }
        else if (legacyFallback) calleeId = defs[0];
        else { ambiguous++; if (kind === 'call' && inPkg.length > 1) diagnose('ambiguous-call-target', lineIdx + 1, name); return; }
      }
      if (!calleeId || calleeId === callerId) return;
      const edgeKind = ((kind === 'call' || kind === 'ref') && isTestFile(r) && !isTestFile(idFile(calleeId))) ? 'test' : kind;
      const key = callerId + ' ' + calleeId + ' ' + edgeKind;
      if (localSet.has(key)) return;
      localSet.add(key);
      local.push({ from: callerId, to: calleeId, kind: edgeKind, weight: 1 });
    };
    // Push an edge to an ALREADY-RESOLVED callee id — used for namespace/default import member-access,
    // where the callee is resolved via the import binding rather than bare-name lookup.
    const addResolved = (lineIdx, calleeId, kind = 'call', ownerId = null) => {
      const caller = enclosing(lineIdx + 1);
      let callerId;
      if (caller) callerId = caller.id; else { callerId = r + ':<module>'; hasModule = true; }
      if (ownerId) callerId = ownerId;
      if (!calleeId || calleeId === callerId) return;
      const edgeKind = ((kind === 'call' || kind === 'ref') && isTestFile(r) && !isTestFile(idFile(calleeId))) ? 'test' : kind;
      const key = callerId + ' ' + calleeId + ' ' + edgeKind; // call & ref to the same target coexist
      if (localSet.has(key)) return;
      localSet.add(key);
      local.push({ from: callerId, to: calleeId, kind: edgeKind, weight: 1 });
    };
    const callRe = /([A-Za-z_$][\w$]*)\s*\(/g;
    // T3.1 (verifier): a JS/TS method declared at the start of its line — an object-literal or class
    // method (`adapter(config) {`, `async transformRequest(data) {`) or a TS signature
    // (`optional(): Base {`, `clone(def?: D): this;`) — declares; it does not call. The test is
    // the token after the balanced parameter list: `{` or a `:` return type (no call is followed
    // by either), looking ahead a few lines when the parameters wrap.
    const METHOD_PREFIX_RE = /^\s*(?:(?:async|static|get|set|public|private|protected|readonly|override|abstract|declare)\s+)*\*?\s*$/;
    // JavaScript has no return types, so only `{` declares there. In TypeScript a `:` after the
    // parameters is a return type unless the line is a ternary branch: `c ?\n  pick(x) :\n  other(x)`
    // puts a call at line start with a `:` after it. A `:` that ends its line, or a previous code line
    // ending in `?` or `:`, marks a branch.
    const isTs = lang?.id === 'typescript';
    const prevCodeLine = (i) => { for (let j = i - 1; j >= 0; j--) if (lines[j].trim()) return lines[j].trimEnd(); return ''; };
    const jsMethodDeclarator = (i, ln, m) => {
      if (!METHOD_PREFIX_RE.test(ln.slice(0, m.index))) return false;
      let depth = 0;
      for (let j = i, k = m.index + m[1].length; j < lines.length && j < i + 30; j++, k = 0) {
        const s2 = j === i ? ln : lines[j];
        for (; k < s2.length; k++) {
          if (s2[k] === '(') depth++;
          else if (s2[k] === ')' && --depth === 0) {
            const after = s2.slice(k + 1);
            if (/^\s*\{/.test(after)) return true;
            if (!isTs || !/^\s*:/.test(after)) return false;
            return !/:\s*$/.test(s2) && !/[?:]$/.test(prevCodeLine(i));
          }
        }
      }
      return false;
    };
    const refRe = /[(,]\s*([A-Za-z_$][\w$]*)\s*(?=[,)])/g;
    // finding #12: body-less TS overload stubs have NO range, so declStarts can't cover them. A line
    // shaped `name(params)[: Ret];` whose ENCLOSING range is a CLASS is a signature, not code — skip
    // callRe AND refRe there (refRe on stub params would fabricate ref edges to short repo symbols,
    // the #10 magnet class). Name-independent, one regex test per line — no per-match RegExp. The
    // class gate narrows the spec's unconditional line guard: the same shape inside a FUNCTION body
    // is an ordinary call statement (`finish(code);` — review-measured: the unconditional guard hits
    // 675 tracked js/ts lines, 382 of them non-keyword-led statements) whose edges must survive;
    // class bodies cannot contain statements, so the gate suppresses nothing real — with ONE known
    // residual (review-verified): a bare call statement inside an ES2022 `static {}` block is
    // stub-shaped with a class enclosing, so its class-attributed edge is suppressed. Accepted:
    // rare construct, and pre-#12 that edge mis-attributed the call to the class node anyway.
    // Module-level TS overload stubs need no guard at all — each stub line matches the function rule
    // in both tiers, so declStarts covers it (pinned in tests/accessor-overload-truth.test.mjs).
    const STUB_LINE_RE = /^\s*(?:(?:public|private|protected|static|readonly|abstract|override|async)\s+)*[A-Za-z_$][\w$]*\s*\([^;{]*\)\s*(?::[^{;]*)?;\s*$/;
    const extendsRe = /\bclass\s+[A-Za-z_$][\w$]*\s+extends\s+([A-Za-z_$][\w$]*)/g;
    const csBaseRe = /\b(?:class|struct|record)\s+[A-Za-z_]\w*(?:<[^>]*>)?\s*:\s*([A-Za-z_][\w.]*)/g; // C# `class A : Base, IFace` -> Base
    const isCs = lang?.id === 'csharp';
    // C and C++ share both gates below verbatim: a prototype is a declaration in either language,
    // and `p->m()` reaches its target through a pointer in either.
    const isCpp = lang?.family === 'c';
    // A C++ PROTOTYPE IS A DECLARATION, NOT A CALL. `double area() const;` is the same call shape
    // as `area();`, so without this every header prototype fabricates an edge FROM whatever encloses
    // it TO the real definition — a class node "calling" its own methods, and a free prototype at
    // namespace scope hanging its edge on <module>. STUB_LINE_RE can't cover it: that gate requires
    // a class enclosing (C++ prototypes sit at namespace scope too) and its optional-modifier
    // prefix doesn't admit a return TYPE. The distinguishing evidence is the return type: a call
    // statement has no bare identifier before the callee, a declaration always does. Leading
    // keywords that can precede a call (`return foo(x);`) are excluded so real calls still wire.
    const CPP_PROTO_RE = /^\s*(?!(?:return|throw|delete|new|case|else|co_return|co_await|co_yield)\b)(?:[A-Za-z_~][\w:<>,*&]*\s+)+[*&\s]*(?:~?[A-Za-z_]\w*)\s*\([^;{}=]*\)\s*(?:const|volatile|noexcept\s*\([^)]*\)|noexcept|override|final|&&|&|=\s*(?:0|default|delete)|\s)*;\s*$/;
    const instanceofRe = /\binstanceof\s+([A-Za-z_$][\w$]*)/g; // `x instanceof X` -> ref to class X
    const pyBasesRe = /^\s*class\s+[A-Za-z_]\w*\s*\(([^)]*)\)/;
    // finding #10 (T-10.2): >0 while inside a spilled multi-line signature; the ranges it belongs to
    // keep collecting param tokens until the cumulative paren balance closes.
    let contDepth = 0, contRanges = null;
    for (let i = 0; i < lines.length; i++) {
      const ln = lines[i];
      // finding #10 (T-10.2): signature-line + continuation state — decided BEFORE any scan (and
      // before the stub-line `continue`, which must not desync the balance). `sigLine` suppresses
      // refRe ONLY; callRe/inherit/instanceof scans are untouched. Accepted recall loss: a ref
      // argument inside a single-line decl+body (`const f = () => emit(handler)`) — decl lines are
      // where the measured fabrication lives, body-line refs are unaffected.
      let sigLine = false;
      if (contDepth > 0) {
        sigLine = true;
        for (const rg of contRanges) sweepInto(paramsOf.get(rg), ln);
        for (let k = 0; k < ln.length; k++) { if (ln[k] === '(') contDepth++; else if (ln[k] === ')') contDepth--; }
        if (contDepth <= 0) { contDepth = 0; contRanges = null; }
      } else if (startLines.has(i + 1)) {
        sigLine = true;
        for (const rg of ranges) {
          if (rg.start !== i + 1) continue;
          const d = sigSpill(ln, rg.name, paramsOf.get(rg));
          if (d > 0) { contDepth = d; (contRanges = contRanges || []).push(rg); }
        }
      }
      if (isPy) {
        const pm = pyBasesRe.exec(ln);
        if (pm) for (const part of pm[1].split(',')) {
          const base = part.trim();
          if (!base || base.includes('=')) continue;
          const name = base.replace(/^.*\./, '');
          // T3.1: `flask.views.View` carries the module that defines it (`views`) as evidence
          const qualifier = base.includes('.') ? base.split('.').slice(-2)[0].trim() : null;
          if (/^[A-Za-z_]\w*$/.test(name)) addEdge(i, name, 'inherit', 0, qualifier || null);
        }
      } else {
        extendsRe.lastIndex = 0; let xm;
        while ((xm = extendsRe.exec(ln))) addEdge(i, xm[1], 'inherit');
        if (isCs) {
          csBaseRe.lastIndex = 0;
          while ((xm = csBaseRe.exec(ln))) { const base = xm[1].split('.').pop(); if (base) addEdge(i, base, 'inherit'); }
        }
      }
      if (isDts) continue; // T3.1: a .d.ts line declares — no call or ref edges leave a declaration file
      if (STUB_LINE_RE.test(ln) && enclosing(i + 1)?.kind === 'class') continue; // overload-stub line (finding #12): no calls, no refs
      if (isCpp && CPP_PROTO_RE.test(ln)) continue; // a prototype declares; it does not call (and its params are bindings, not refs)
      callRe.lastIndex = 0; let m;
      while ((m = callRe.exec(ln))) {
        // An object-method declarator is not a call to a repo-wide same-named function.
        if (/[,{]\s*$/.test(ln.slice(0, m.index)) && /^\s*\([^)]*\)\s*\{/.test(ln.slice(m.index + m[1].length))) continue;
        if (isJs && jsMethodDeclarator(i, ln, m)) continue;
        // Round 2, finding #9: `...fn(` (the char before the `.` is another `.`) is a SPREAD call,
        // not a member call — the backward identifier match below can never succeed on dots, so the
        // member branch silently dropped the edge (trend.mjs:metrics showed 0 callers). Fall through
        // to addEdge instead. Verified non-cases: `a?.b(` has [m.index-2]==='?' (member branch,
        // unchanged); `...obj.fn(` matches at `fn` with [idx-2]==='j' (member branch, correct).
        // Accepted noise: `1..toString(` and the syntax error `x...y(` now reach addEdge — both
        // resolve only if the name is a repo symbol; harmless.
        // C++ `p->m()` is a call THROUGH A RECEIVER, exactly like `p.m()` — and must be gated the
        // same way. Without this it fell through to addEdge and resolved by NAME ALONE, which is
        // the magnet the `.` gate exists to close (`logger->info()` wiring to any repo `info`).
        // The receiver's type is evidence only the dispatch tier holds, so the edge is its job.
        // `::` is deliberately NOT gated: it qualifies a SCOPE, not a receiver, and its tail is a
        // real declared name — `geo::make_shape()` resolves by name like any other free call, and
        // a genuine collision still drops through the ordinary ambiguity gate.
        if (isCpp && ln[m.index - 1] === '>' && ln[m.index - 2] === '-') continue;
        if (ln[m.index - 1] === '.' && ln[m.index - 2] !== '.') {
          cand.add(m[1]); // export visibility can change without changing the name or the importer
          // member call obj.fn(): resolve ONLY when obj is a namespace/default import alias (a param or
          // local obj.method() must stay unresolved — see reference-edges PRECISION). This recovers the
          // cross-file usage the bare-name pass can't see (util.merge(), AxiosHeaders.from()).
          const before = ln.slice(0, m.index - 1);
          const om = /([A-Za-z_$][\w$]*)$/.exec(before);
          if (om && !parameterAt(om[1], i + 1) && !bindingAt(om[1], atLine(i + 1, m.index))) {
            if (nsAliasMap && nsAliasMap.has(om[1])) {
              const calleeId = memberTarget(om[1], m[1]);
              if (calleeId) addResolved(i, calleeId, 'call');
            }
            const cls = classOf(om[1]);
            if (cls) addResolved(i, cls, 'ref'); // X.staticMethod() -> the caller depends on the class X
            // X.member.call(...) / X.member.apply(...): the real invocation is of X-file:member.
            if ((m[1] === 'call' || m[1] === 'apply') && nsAliasMap) {
              const chain = /([A-Za-z_$][\w$]*)\.([A-Za-z_$][\w$]*)$/.exec(before);
              if (chain && nsAliasMap.has(chain[1]) && !parameterAt(chain[1], i + 1) && !bindingAt(chain[1], atLine(i + 1, m.index))) {
                cand.add(chain[2]);
                const calleeId = memberTarget(chain[1], chain[2]);
                if (calleeId) addResolved(i, calleeId, 'call');
              }
            }
          }
          continue; // not an import-alias member -> stay precision-safe (no edge)
        }
        // T3.1: `Q::name(` in Rust and C/C++ carries its scope. A std qualifier never names a repo
        // definition; any other qualifier must name the target's owner (or, in Rust, its module).
        let qualifier = null;
        if ((isRust || isCpp) && ln[m.index - 1] === ':' && ln[m.index - 2] === ':') {
          qualifier = /([A-Za-z_]\w*)\s*::\s*$/.exec(ln.slice(0, m.index))?.[1] || null;
          if (qualifier === 'std' || (isRust && RUST_EXTERNAL_ROOTS.has(qualifier))) { cand.add(m[1]); continue; }
        }
        addEdge(i, m[1], 'call', m.index, qualifier);
      }
      if (!sigLine) { // finding #10 (T-10.2): a signature line's params are bindings, not references
        refRe.lastIndex = 0;
        while ((m = refRe.exec(ln))) addEdge(i, m[1], 'ref', m.index + m[0].lastIndexOf(m[1])); // a bare identifier ARGUMENT is a reference (callback/value), not an invocation
      }
      instanceofRe.lastIndex = 0;
      while ((m = instanceofRe.exec(ln))) { const cls = classOf(m[1]); if (cls) addResolved(i, cls, 'ref'); }
    }
    // New usage sites resolve only through lexical declarations or import evidence.
    // A unique name elsewhere in the repository is not evidence for a value binding.
    const lexicalTarget = (use) => {
      const [name, member, ...rest] = use.name.split('.');
      cand.add(name); if (member) cand.add(member);
      if (!member && !aliasMap?.has(name) && !lexicalByName.has(name) && !lexical?.bindingAt(name, use.offset)) return null;
      if (lexical) return knownTarget(use.name, use.offset);
      const owner = enclosing(use.line);
      const ancestors = new Set();
      for (let scope = owner; scope; scope = parentOf.get(scope)) {
        ancestors.add(scope);
        if (valueParamsOf.get(scope)?.has(name) || bindingsByScope.get(scope)?.has(name)) return null;
      }
      if (bindingsByScope.get(null)?.has(name)) return null;
      if (rest.length) return null;
      if (member) return memberTarget(name, member);
      const candidates = lexicalByName.get(name) || [];
      const accessible = candidates.filter(rg => !parentOf.get(rg) || ancestors.has(parentOf.get(rg)));
      const ancestry = [...ancestors];
      const rank = (rg) => parentOf.get(rg) ? ancestry.indexOf(parentOf.get(rg)) : ancestry.length;
      const nearest = accessible.length ? Math.min(...accessible.map(rank)) : Infinity;
      const targets = accessible.filter(rg => rank(rg) === nearest);
      if (targets.length === 1) return targets[0].id;
      return targets.length ? null : aliasMap?.get(name) || null;
    };
    if (isDts) return { edges: local, hasModule, ambiguous, short: shortDropped, unresolved, cand: [...cand].sort(), analysis };
    for (const use of [...usages.jsx, ...usages.values]) {
      const target = lexicalTarget(use);
      const kind = target && (kindById?.get(target) || ranges.find(rg => rg.id === target)?.kind);
      if (target && (!kind || ['function', 'method', 'class'].includes(kind))) addResolved(use.line - 1, target, use.kind);
      else if (use.kind === 'call' && !externalBindings?.has(use.name.split('.')[0])) diagnose('unresolved-jsx-component', use.line, use.name);
    }
    for (const use of usages.decorators || []) {
      const owner = ranges.filter(rg => rg.start > use.line && ['function','method','class'].includes(rg.kind)).sort((a,b) => a.start - b.start)[0];
      const target = lexicalTarget(use);
      if (target && owner) addResolved(use.line - 1, target, 'ref', owner.id);
      else if (!['staticmethod','classmethod','property'].includes(use.name) && !externalBindings?.has(use.name.split('.')[0])) diagnose('unresolved-decorator', use.line, use.name);
      if (use.factory) diagnose('unsupported-decorator-factory', use.line, use.name);
    }
    return { edges: local, hasModule, ambiguous, short: shortDropped, unresolved, cand: [...cand].sort(), analysis };
  }

  return { deriveFileEdges };
}

// finding #40 (WS-H T-40.2): the two remaining global-resolution passes over the assembled node
// universe join this cohesive lib (both are ~30-45-line pure passes; import-resolve stays the
// import-binding home). Neither mutates the graph — each RETURNS what to apply, so the orchestrator
// owns the single write (the pub-walk never reads `pub`, so returning ids-to-stamp is order-safe).

/**
 * v10 PUBLIC API walk — symbols reachable from a package entrypoint (package.json main/module/
 * browser/bin/exports, followed through re-export chains) have callers the graph CANNOT see. This
 * pass does NO fs: the caller injects `readPkg(dir) -> parsed package.json object | null` and the
 * pre-statted `sources` membership map. Returns the Set of node ids to stamp `pub: true`
 * (order-safe: the walk never reads `pub`). Moved verbatim from the extractor; `sources`/
 * `importCandidates` membership + re-export-chain BFS unchanged.
 */
export function markPublicApi({ nodes, relFiles, pkgOf, sources, reExportEdges, readPkg }) {
  const stamp = new Set();
  const entryFiles = new Set();
  const pkgDirs = new Set(['']);
  for (const rf of relFiles) pkgDirs.add(pkgOf(rf));
  const addEntry = (dir, spec) => {
    if (typeof spec !== 'string' || !spec || spec.endsWith('.d.ts') || spec.endsWith('.json')) return;
    const base = (dir ? dir + '/' : '') + spec.replace(/^\.\//, '');
    // finding #11: the ONE candidate list, shared with resolveImport. Membership stays the caller's:
    // `sources` spans every statted file. `.tsx/.jsx` probe BEFORE index candidates (TS resolution).
    for (const cand of importCandidates(base)) {
      const norm = cand.replace(/\/{2,}/g, '/');
      if (sources[norm]) { entryFiles.add(norm); return; }
    }
  };
  const collectExports = (dir, v) => {
    if (typeof v === 'string') addEntry(dir, v);
    else if (v && typeof v === 'object') for (const k of Object.keys(v)) { if (k !== 'types') collectExports(dir, v[k]); }
  };
  for (const dir of pkgDirs) {
    const pkg = readPkg(dir); if (!pkg) continue;
    addEntry(dir, pkg.main); addEntry(dir, pkg.module); if (typeof pkg.browser === 'string') addEntry(dir, pkg.browser);
    if (typeof pkg.bin === 'string') addEntry(dir, pkg.bin);
    else if (pkg.bin && typeof pkg.bin === 'object') for (const v of Object.values(pkg.bin)) addEntry(dir, v);
    collectExports(dir, pkg.exports);
  }
  if (entryFiles.size) {
    const byIdMut = new Map(nodes.map((n) => [n.id, n]));
    const reOut = new Map(); // fromModuleId -> [toIds]
    for (const [a, b] of reExportEdges) { if (!reOut.has(a)) reOut.set(a, []); reOut.get(a).push(b); }
    const seenFiles = new Set(), queue = [...entryFiles];
    for (let qi = 0; qi < queue.length; qi++) { // index-pointer, not shift(): O(frontier) pops go quadratic (finding 9)
      const file = queue[qi];
      if (seenFiles.has(file)) continue;
      seenFiles.add(file);
      for (const n of nodes) if (n.file === file && n.exports && n.kind !== 'module') stamp.add(n.id);
      for (const to of reOut.get(file + ':<module>') || []) {
        if (to.endsWith(':<module>')) queue.push(to.slice(0, -':<module>'.length));
        else { const n = byIdMut.get(to); if (n && n.exports) stamp.add(n.id); }
      }
    }
  }
  return stamp;
}

/**
 * Typed-receiver dispatch (Java/C#): resolve each {from, recvType, method} intent against the WHOLE
 * graph — the receiver's class must resolve to exactly ONE file and the qualified method must be a
 * real node; anything ambiguous or absent is dropped and counted, never guessed. Returns
 * {edges, wired, dropped}; tri-keys are appended to the caller-owned `existingTriKeys` (today's
 * semantics — the caller dedups the appended edges against the rest of the edge set). Moving it here
 * mechanically clears #40's named shadowing smells (`rel` loop-var vs the `rel()` fn; a `files`
 * local vs the global).
 */
export function resolveTypedIntents({ intentsByFile, nodeIdSet, existingTriKeys }) {
  const edges = [];
  let wired = 0, dropped = 0;
  if (!intentsByFile.size) return { edges, wired, dropped };
  const classFiles = new Map(); // class name -> Set(rel files that define it, per owner-qualified ids)
  for (const id of nodeIdSet) {
    const m = /^(.+):([A-Za-z_$][\w$]*)\.[^.]+$/.exec(id);
    if (!m) continue;
    if (!classFiles.has(m[2])) classFiles.set(m[2], new Set());
    classFiles.get(m[2]).add(m[1]);
  }
  for (const relFile of [...intentsByFile.keys()].sort()) {
    for (const it of intentsByFile.get(relFile)) {
      const defFiles = classFiles.get(it.recvType);
      if (!defFiles) { dropped++; continue; } // unknown class -> never guess
      let toId = null;
      if (defFiles.size === 1) toId = [...defFiles][0] + ':' + it.recvType + '.' + it.method;
      else if ([...defFiles].every((f) => langOfPath(f)?.id === 'cpp')) {
        // A C++ class is DEFINED ACROSS FILES by construction: inline members in the header,
        // the rest out of line in the .cpp. "Defined in exactly one file" therefore answers NO
        // for essentially every real C++ class, which would make this tier dead code on the
        // language. The precision question is really about the METHOD being dispatched, so ask
        // it there: exactly one `Type.method` node in the repo is a fact, and two still drop
        // (a second class of the same name that also defines the method is a genuine ambiguity).
        const cands = [...defFiles].map((f) => f + ':' + it.recvType + '.' + it.method).filter((id) => nodeIdSet.has(id));
        if (cands.length === 1) toId = cands[0];
      }
      if (!toId || !nodeIdSet.has(toId) || !nodeIdSet.has(it.from) || it.from === toId) { dropped++; continue; }
      const kind = (isTestFile(idFile(it.from)) && !isTestFile(idFile(toId))) ? 'test' : 'call';
      const key = it.from + '\t' + toId + '\t' + kind;
      if (existingTriKeys.has(key)) continue;
      existingTriKeys.add(key);
      edges.push({ from: it.from, to: toId, kind, weight: 1 });
      wired++;
    }
  }
  return { edges, wired, dropped };
}
