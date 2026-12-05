// Extractor stage 2, SCAN (ENG-26): per-file symbol discovery. Reads (or replays from the scan
// cache) every source file and builds its nodes, line ranges, dispatch products and staleness
// stamp. Moved verbatim from runExtract; the per-language decisions come from lib/languages.mjs.

import { scanSymbols, bodyEnd, parseSignature, DYNAMIC_RE } from './lang-rules.mjs'; // finding 25: pure per-language rules
import { cyclomatic, nestingDepth } from './complexity.mjs'; // F4: per-symbol complexity/nesting
import { sameLineDeclarations } from './analysis-completeness.mjs';
import { maskJs, maskPy, maskRuby } from './masking.mjs'; // comment/string/regex-literal blanking (one truth, shared with codemod's rewrite gate)
import { scanStaticUsages } from './static-usages.mjs';
import { createOwnerStack } from './enclosing.mjs'; // finding #21: live open-class stack (property-pinned identical to the linear scan)
import { sha1 } from './hash.mjs';
import { langOfPath, isJsTs as isJsTsPath } from './languages.mjs';

// ENG-28: node `loc` is capped so body readers stay bounded; a capped node carries `locCapped` (its
// true span) and meta.locCapped counts them, so the cap is reported instead of silent.
export const LOC_CAP = 2000;

/**
 * finding 8: one mask per file per language. maskPy previously ran up to 4x per Python file
 * (symbol scan, extents, import binding, edge scan) and maskJs 2x per JS-family file (extents +
 * edges) — measured at 52% of a Python-corpus extract. Masking is a pure function of the text, so
 * the result is cached by rel path (extraction is one-shot per process; fileSyms already retains
 * every raw text, so the masked copy does not change the memory complexity class).
 */
export function createMaskCache() {
  const maskCache = new Map(); // `${rel}\x00${kind}` -> masked text
  return function maskedOnce(relPath, kind, text) {
    const k = relPath + '\x00' + kind;
    let v = maskCache.get(k);
    if (v === undefined) {
      v = kind === 'py' ? maskPy(text)
        : kind === 'rb' ? maskRuby(text)
        // C++ include scanning needs the comments gone but the string VALUES intact — the include
        // path lives inside the quotes, which the default mode blanks.
        : kind === 'cppinc' ? maskJs(text, { keepValues: true })
        : maskJs(text, langOfPath(relPath)?.hashComment ? { hashComment: true } : undefined); // PHP `#` comments (finding #13)
      if (kind === 'js' && isJsTsPath(relPath)) v = scanStaticUsages(v, relPath).code;
      maskCache.set(k, v);
    }
    return v;
  };
}

/**
 * Discover every file's symbols. `run.cacheDirty` is set when any file takes the read path.
 * Returns the per-run products the later stages read.
 */
export async function scanFiles(run) {
  const { opts, files, rel, roleFor, maskedOnce, useCtags, ctagsSymbols, ast, oldCache, newCache, stampTier } = run;
  const { readFileSync, statSync } = run.fs;
  let scanCount = 0;
  const scanFile = (f, text) => {
    scanCount++;
    const r = rel(f), executable = isJsTsPath(r) ? maskedOnce(r, 'js', text) : text;
    return (useCtags && ctagsSymbols(f)) || scanSymbols(f, executable, (kind) => maskedOnce(r, kind, text));
  };

  // ---- build nodes per file, with line ranges ----
  const nodes = [];
  const fileSyms = new Map(); // file -> {text, ranges:[{id,name,start,end,kind}]}
  const dispatchByFile = new Map(); // file -> [{from,to}] dispatch edges (tree-sitter engine only)
  const typedLangsSeen = new Set(); // 'java'|'csharp' actually processed by the AST tier this run (banner)
  const typedIntentsByFile = new Map(); // rel -> [{from, recvType, method}] Java/C# typed-receiver calls, resolved globally after all nodes exist
  // v7 STALENESS STAMPS: per-file size+mtime recorded in meta.sources so query tools can cheaply
  // detect that the graph no longer matches disk ("aware" — an agent must know its map is stale).
  const sources = Object.create(null);
  // v10 CONFIDENCE CALIBRATION: files using dynamic dispatch (computed member calls, getattr,
  // non-literal require, event emitters) hide call edges no static map can see. Record WHERE, so
  // answer-time tools can say "0 callers, but this repo routes calls dynamically in N file(s) —
  // absence of callers is weaker evidence" instead of sounding equally sure everywhere.
  const dynamicFiles = [];
  const analysisParts = [];
  const astGrammarsUsed = new Set(); // ENG-29: every grammar this map relies on, stamped into meta.astEngine
  for (const f of files) {
    const r = rel(f);
    // null only for a single-file target, whose rel path is '' (no language-specific treatment)
    const lang = langOfPath(r);
    const isPy = lang?.id === 'python';
    const isJsTs = lang?.family === 'js'; // finding #11: .mts/.cts are TS files
    const langKey = lang?.dispatchKey ?? null; // #14: Ruby/PHP join the dispatch tier; C++ then C follow (non-goal 8 / A2)
    // Does the AST tier owe this file products (methods/dispatch/complexity)? Drives cache-hit
    // validity — a hit without them must re-scan — and the lazy engine load below (Spec A).
    const needsAst = opts.engine !== 'regex' && ((isJsTs && ast.probe.ts) || (langKey && ast.probe[langKey]));
    if (needsAst) astGrammarsUsed.add(isJsTs && ast.probe.ts ? 'typescript' : langKey);

    // ---- finding 10: stamp tier — one stat, zero reads for an unchanged file ----
    const oldHit = stampTier ? oldCache.files[r] : null;
    if (oldHit && oldHit.stamp && oldHit.hash && oldHit.nodes && oldHit.ranges // #19: `syms` dropped from the product set
        && (!needsAst || (oldHit.ast && (!isJsTs || oldHit.cx)))) {
      let stq = null; try { stq = statSync(f); } catch { stq = null; }
      if (stq && stq.size === oldHit.stamp.s && Math.round(stq.mtimeMs) === oldHit.stamp.m) {
        sources[r] = { s: oldHit.stamp.s, m: oldHit.stamp.m, h: oldHit.hash };
        if (oldHit.dyn) dynamicFiles.push(r);
        if (oldHit.analysis) analysisParts.push(oldHit.analysis);
        for (const n of oldHit.nodes) nodes.push(n); // this-run-private objects (the cache is JSON.parse'd fresh per run)
        fileSyms.set(f, { text: null, ranges: oldHit.ranges }); // text pulled lazily IF a landscape change needs it
        if (needsAst && isJsTs) {
          const tsr = oldHit.ast.tsr;
          if (tsr && tsr.dispatch && tsr.dispatch.length) dispatchByFile.set(f, tsr.dispatch);
        }
        if (needsAst && langKey) {
          typedLangsSeen.add(langKey);
          const d = oldHit.ast.d;
          if (d) {
            if (d.thisCalls.length) dispatchByFile.set(f, (dispatchByFile.get(f) || []).concat(d.thisCalls));
            if (d.typedIntents.length) typedIntentsByFile.set(r, d.typedIntents);
          }
        }
        if (newCache) newCache.files[r] = oldHit; // carry every product (rex/bind/def included) forward
        continue;
      }
    }

    // finding 4: stat BEFORE read and re-stat after, re-reading on mismatch — stamping from a single
    // post-read stat let a file modified between read and stat carry a fresh stamp over stale bytes
    // (a permanently false-fresh graph with no external tooling involved). If the file won't hold
    // still after 3 attempts, stamp it impossible (s:-1) so checkStaleness always flags it — the
    // failure mode is fail-STALE, never fail-fresh.
    let text = null, st = null;
    for (let attempt = 0; attempt < 3; attempt++) {
      let pre; try { pre = statSync(f); } catch { pre = null; }
      try { text = readFileSync(f, 'utf8'); } catch { text = null; }
      if (text == null) break;
      let post; try { post = statSync(f); } catch { post = null; }
      if (pre && post && pre.size === post.size && pre.mtimeMs === post.mtimeMs) { st = post; break; }
      st = null; // changed while reading — retry
    }
    if (text == null) continue;
    run.cacheDirty = true; // this file took the read path — the cache entry is (re)built
    const contentHash = sha1(text); // stamped into meta.sources (verify tier) and keys the scan cache
    sources[r] = st
      ? { s: st.size, m: Math.round(st.mtimeMs), h: contentHash }
      : { s: -1, m: 0, h: contentHash }; // never-fresh stamp for a file that kept changing
    const fileAnalysis = isJsTs ? sameLineDeclarations(scanStaticUsages(maskJs(text, { statementRegex: true }), r).code, r) : { count: 0, diagnostics: [] };
    analysisParts.push(fileAnalysis);
    const dynamicCode = isPy ? maskedOnce(r, 'py', text) : isJsTs ? maskedOnce(r, 'js', text) : text;
    const isDyn = DYNAMIC_RE.test(dynamicCode) || (isPy && /\bset_defaults\s*\([^)]*\bfunc\s*=/.test(dynamicCode) && /\.func\s*\(/.test(dynamicCode));
    if (isDyn) dynamicFiles.push(r);
    let syms;
    let astHit = null; // the cache entry serving this file's AST products (fully-valid hit only)
    if (opts.cache) {
      const h = contentHash;
      const hit = oldCache && oldCache.files[r];
      const hitOk = hit && hit.hash === h && (!needsAst || (hit.ast && (!isJsTs || hit.cx)));
      // finding #19 (T-19.1): `syms` are no longer stored (symbols sat in the cache 3x as
      // syms+nodes+ranges). A content-hash hit therefore replays the FULL stamp-tier product set —
      // nodes/ranges/dyn/ast dispatch/typed intents, entry carried forward wholesale — with the
      // text already read and the stamp refreshed. Same validity gate as the stamp tier: rulesSig
      // unchanged (role verdicts are baked into cached nodes) plus the ast/cx conjuncts above;
      // anything less falls through to a fresh scanFile (ast products, which are role-free, still
      // reuse via astHit when content-valid).
      if (hitOk && hit.nodes && hit.ranges && oldCache.rulesSig === run.rulesSig) {
        for (const nd of hit.nodes) nodes.push(nd); // this-run-private objects (cache JSON.parse'd fresh per run)
        fileSyms.set(f, { text, ranges: hit.ranges });
        if (needsAst && isJsTs) {
          const tsr = hit.ast.tsr;
          if (tsr && tsr.dispatch && tsr.dispatch.length) dispatchByFile.set(f, tsr.dispatch);
        }
        if (needsAst && langKey) {
          typedLangsSeen.add(langKey);
          const d = hit.ast.d;
          if (d) {
            if (d.thisCalls.length) dispatchByFile.set(f, (dispatchByFile.get(f) || []).concat(d.thisCalls));
            if (d.typedIntents.length) typedIntentsByFile.set(r, d.typedIntents);
          }
        }
        newCache.files[r] = hit; // carry every product (rex/bind/def/edges included) forward
        hit.stamp = st ? { s: st.size, m: Math.round(st.mtimeMs) } : null; // refreshed stamp
        hit.dyn = isDyn ? 1 : 0; // identical by construction (same text)
        continue;
      }
      if (hitOk) astHit = hit;
      syms = scanFile(f, text); // cache miss -> re-scan
      newCache.files[r] = { hash: h };                                // prune deleted files (only current)
      if (astHit) { newCache.files[r].ast = astHit.ast; newCache.files[r].cx = astHit.cx; }
    } else {
      syms = scanFile(f, text);
    }
    const seen = new Set();
    // A ctags accelerator also reads raw JSX: reject declarations whose executable source line is blank.
    if (isJsTs) { const executable = maskedOnce(r, 'js', text).split(/\r?\n/); syms = syms.filter(s => executable[s.line - 1]?.trim()); }
    syms = syms.filter((s) => { const k = s.name + ':' + s.line; if (seen.has(k)) return false; seen.add(k); return true; }).sort((a, b) => a.line - b.line);
    const lines = text.split(/\r?\n/);
    const total = lines.length;
    // Body extents are measured on MASKED lines: stripSC alone is line-local, so a multi-line template
    // literal (or block comment) containing braces desynced the brace counter and bodies swallowed
    // whole neighboring functions (a 5-line helper recorded as 550 loc on vite — poisoning
    // context-pack size, complexity, and body-confirmed duplication). maskJs/maskPy carry string/
    // comment state ACROSS lines; ${} interpolations stay live so real code still counts.
    const scanLines = (lang?.mask ? maskedOnce(r, lang.mask, text) : text).split(/\r?\n/);
    const fileRole = roleFor(r);
    // When the tree-sitter engine is active it OWNS JS/TS method discovery (class-qualified ids) and the
    // dispatch edges; the regex scanner still owns classes, functions and const-arrow functions (which
    // the parse-tree walk doesn't cover). extractJsTs returns null on any parse failure -> keep the regex
    // methods (graceful per-file fallback). Build the qualified ids in ONE parser so dispatch from/to
    // always match an emitted node — never a second line-containment guess that could silently disagree.
    let tsResult = null;
    let fileCx = null;    // hit: {nodeId -> exact cx} lookup; miss: collector recorded into the cache entry
    let engForFile = null;
    if (isJsTs && needsAst) {
      if (astHit) {
        tsResult = astHit.ast.tsr; // includes the null-on-parse-failure state, memoized deterministically
        fileCx = astHit.cx;
      } else {
        engForFile = await ast.tsEngineGet(); // FIRST real need -> the one-time WASM init happens here
        if (engForFile) {
          tsResult = engForFile.extractJsTs(text, r);
          fileCx = Object.create(null);
          if (newCache) { newCache.files[r].ast = { tsr: tsResult }; newCache.files[r].cx = fileCx; }
        }
      }
      // the parse tree owns method_definition nodes; class-FIELD arrows (`handleClick = () => {}`)
      // are only discovered by the regex scan (field: true), so they must survive the handoff.
      if (tsResult) syms = syms.filter((s) => s.kind !== 'method' || s.field);
    }
    const fileNodesStart = nodes.length; // finding 10: this file's node slice, cached for stamp-tier reuse
    const ranges = [];
    const fileIds = new Set(); // per-file id uniqueness — duplicate ids corrupt byName/edges/diff keys
    // finding #21 (T-21.2): live open-class stack replaces the per-method scan over ranges-so-far —
    // syms is line-sorted (classes precede their methods), so pushes arrive start-ascending and each
    // method's owner is an amortized-O(1) query with the scan's exact semantics (strict
    // `start > rg.start`: a class starting on the method's own line never owns it; property-pinned).
    const openClasses = createOwnerStack();
    syms.forEach((s) => {
      const start = s.line;
      // real body extent (brace match / dedent), NOT next-symbol-line — so the last symbol can't
      // run to EOF and absorb the trailing top-level code (the fabricated-edge bug).
      const end = Math.min(bodyEnd(scanLines, start - 1, lang?.indentExtents ?? false) + 1, total);
      const loc = Math.min(end - start + 1, LOC_CAP);
      // Owner-qualified id (`file:Type.method`, matching the tree-sitter tier's scheme). Rust/Go owners
      // come from the scan (impl/receiver); Python + JS/TS methods resolve to the ENCLOSING class range
      // (classes precede their methods in the line-sorted ranges). Same-file same-name methods across
      // classes/impls/receivers were previously ONE colliding id.
      let owner = s.owner;
      if (!owner && s.kind === 'method') {
        const best = openClasses.ownerOf(start);
        if (best) owner = best.name;
      }
      if (s.field && !owner) return; // arrow-field candidate with no enclosing class -> not a method
      let id = r + ':' + (owner ? owner + '.' + s.name : s.name);
      if (fileIds.has(id)) id += '@' + start; // last-resort disambiguator (e.g. TS overload stubs)
      fileIds.add(id);
      const range = { id, name: s.name, start, end, kind: s.kind };
      ranges.push(range);
      if (s.kind === 'class') openClasses.push(range);
      const node = { id, label: s.name, kind: s.kind, file: r, line: start, loc, exports: s.exports, domain: '', summary: '', role: fileRole };
      if (end - start + 1 > LOC_CAP) node.locCapped = end - start + 1; // ENG-28: the cap is reported, never silent
      if (s.kind === 'function' || s.kind === 'method') {
        node.signature = parseSignature(lines[start - 1] || '', s.name, isPy); // F3: contract for callers
        // F4: approximate cyclomatic complexity + max nesting from the SAME body extent (lines [start, end]).
        // Only function/method nodes carry these (a class/module has no single control-flow body).
        const body = lines.slice(start - 1, start - 1 + loc).join('\n');
        const cxLang = isPy ? 'py' : 'js';
        // Exact McCabe via tree-sitter for JS/TS when the tier is active (TS grammar is a JS superset
        // for control-flow counting); otherwise the regex F4 approximation. maxDepth stays regex F4 —
        // exact nesting is a later increment. Rust/Go/Python always use regex (no TS grammar match).
        // Exact values ride the scan cache (Spec A): a hit looks them up; a miss computes + records.
        let cx = null;
        if (isJsTs && fileCx) {
          if (astHit) cx = Object.prototype.hasOwnProperty.call(fileCx, id) ? fileCx[id] : null;
          else if (engForFile) {
            // finding 7: exact complexity = 1 + decision nodes starting within the symbol's extent
            // rows, summed from the whole-file parse's per-row tally — the identical decision set
            // the old per-body slice re-parse counted, without a re-parse per symbol. The re-parse
            // survives only as the whole-file-parse-failed fallback.
            const dr = tsResult && tsResult.decisionRows;
            if (dr) {
              let d = 0;
              for (let row = start, stop = start + loc - 1; row <= stop; row++) d += dr[row] || 0;
              cx = fileCx[id] = 1 + d;
            } else cx = fileCx[id] = engForFile.cyclomaticExact(body);
          }
        }
        node.complexity = cx != null ? cx : cyclomatic(body, cxLang);
        // Spec H: Type-3 statement fingerprints ride the same parse (>=6 statements only).
        const t3 = tsResult && tsResult.t3ByLine && tsResult.t3ByLine[start];
        if (t3) node.t3 = t3;
        node.maxDepth = nestingDepth(body, cxLang);
      }
      nodes.push(node);
    });
    // Tree-sitter method nodes: class-qualified id, BARE label (so byName / codemod's ambiguity guard /
    // overlap clustering keep keying on the same bare name), exact complexity from the parse tree;
    // signature + maxDepth reuse the regex F3/F4 helpers on the method's source slice (exact nesting is a
    // later increment). Added to `ranges` so deriveFileEdges attributes a call FROM a method to its
    // qualified id — the same id the dispatch edge uses for `from` (enclosing() prefers the method over
    // its containing class by largest start, so the qualified method id wins).
    if (tsResult) {
      for (const m of tsResult.methods) {
        const start = m.line;
        const end = Math.min(m.endLine, total);
        const loc = Math.min(end - start + 1, LOC_CAP);
        const body = lines.slice(start - 1, end).join('\n');
        let mid = m.id;
        // finding #12: a cross-tier id collision suffixes '@' + 1-based start line (the regex tier's
        // scheme at the fileIds check above) instead of silently dropping the node — the drop was how
        // a setter vanished whenever the regex tier had already claimed the getter's id.
        if (fileIds.has(mid)) mid += '@' + start;
        if (fileIds.has(mid)) continue; // still colliding (same line): ids must stay unique
        fileIds.add(mid);
        ranges.push({ id: mid, name: m.label, start, end, kind: 'method' });
        nodes.push({
          id: mid, label: m.label, kind: 'method', file: r, line: start, loc,
          ...(end - start + 1 > LOC_CAP ? { locCapped: end - start + 1 } : {}),
          exports: false, domain: '', summary: '', role: fileRole,
          signature: parseSignature(lines[start - 1] || '', m.label, false),
          complexity: m.complexity,
          maxDepth: nestingDepth(body, 'js'),
          ...(tsResult.t3ByLine && tsResult.t3ByLine[start] ? { t3: tsResult.t3ByLine[start] } : {}),
        });
      }
      if (tsResult.dispatch.length) dispatchByFile.set(f, tsResult.dispatch);
    }
    // Java/C#/Python/Go/Rust: AST dispatch tier (edges only — regex owns the nodes). this/self/
    // receiver calls resolve in-file now; typed-receiver intents wait for the global pass (the
    // receiver's type may live anywhere). Products ride the scan cache exactly like the JS/TS
    // tier's (Spec A); Spec F adds the three dedicated walkers.
    if (langKey && needsAst) {
      typedLangsSeen.add(langKey);
      let d = null;
      if (astHit) d = astHit.ast.d;
      else {
        const eng = await ast.langEngineFor(langKey);
        d = (eng && eng.extractDispatch(text, r)) || null;
        if (eng && newCache) newCache.files[r].ast = { d };
      }
      if (d) {
        if (d.thisCalls.length) dispatchByFile.set(f, (dispatchByFile.get(f) || []).concat(d.thisCalls));
        if (d.typedIntents.length) typedIntentsByFile.set(r, d.typedIntents);
      }
    }
    fileSyms.set(f, { text, ranges });
    // finding 10: record the stamp-tier products for the next run. `nodes` are stored as built
    // (run-global fields like `pub` are stripped at cache-write time); rex/bind/def attach in their
    // own passes below.
    if (newCache) {
      const entry = newCache.files[r];
      entry.stamp = st ? { s: st.size, m: Math.round(st.mtimeMs) } : null;
      entry.dyn = isDyn ? 1 : 0;
      entry.analysis = fileAnalysis;
      entry.nodes = nodes.slice(fileNodesStart);
      entry.ranges = ranges;
    }
  }
  return { nodes, fileSyms, dispatchByFile, typedLangsSeen, typedIntentsByFile, sources, dynamicFiles, analysisParts, scanCount, astGrammarsUsed };
}
