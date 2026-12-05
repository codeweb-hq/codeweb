#!/usr/bin/env node
// codeweb codemod (F8) — turn a consolidation OPPORTUNITY (or an explicit merge) into a concrete,
// gate-checked edit PLAN, and optionally APPLY it. Default is plan-only (pure). --write is
// conservative + REVERSIBLE: it refuses when the plan predicts a regression or a loser label can't
// be rewritten unambiguously, backs up every touched file, applies the edits, RE-EXTRACTS, and
// reverts byte-for-byte if the structural gate regresses. Source-rewriting is structural best-effort
// (it never re-introduces the byName guessing the extractor refuses). Built on ./lib/graph-ops.mjs
// (shares applyEdit / gateVerdict / chooseCanonical — one truth with simulate-edit/optimize).
//
// Usage: node codemod.mjs [graph.json] (--opportunity <ovId> | --merge <ids> --into <id>) [--json] [--write]   (or set CODEWEB_WS, or run from a mapped repo)
// Exit: 0 ok, 1 predicted/actual regression (no net change), 2 usage/IO/ambiguous.

import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { resolve, dirname, join, posix, isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';
import { normalizeGraph, buildIndex, callersOf, importersOf, impactOf, applyEdit, structuralRegressions, chooseCanonical, resolveSymbol, gateVerdict } from './lib/graph-ops.mjs';
import { maskAligned } from './lib/masking.mjs';
import { isJsTs, langOfPath } from './lib/languages.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const USAGE = 'usage: codemod.mjs [graph.json] (--opportunity <ovId> | --merge <ids> [--into <id>]) [--json] [--write]   (or set CODEWEB_WS, or run from a mapped repo)'; // F14a: --into is optional (survivor inferred)
import { die, emitJson, finish, loadGraph, parseArgs, rejectExtra } from './lib/cli.mjs';
import { confinedSourcePath, realpathOrNull } from './lib/trust.mjs'; // MCP-06/SEC-01: --write stays inside the mapped root

// finding 24: THE flag loop (lib/cli.mjs parseArgs) — one unknown-flag policy, --help included.
const { opts, pos } = parseArgs(process.argv.slice(2), {
  usage: USAGE,
  flags: {
    json: { type: 'bool', default: false },
    write: { type: 'bool', default: false },
    opportunity: { type: 'string', default: null },
    merge: { type: 'string', default: null },
    into: { type: 'string', default: null },
  },
});
const { json, merge, into } = opts, doWrite = opts.write, opp = opts.opportunity;
if (opp == null && merge == null) die(USAGE, 2);
// SEC-04 defense in depth: the MCP server runs every child with CODEWEB_MCP=1 and serves codemod
// as plan-only. Even if a future argv bug smuggles --write through, refuse before touching source.
if (doWrite && process.env.CODEWEB_MCP === '1') die('codemod: --write is not available through MCP (plan-only there). Run codeweb codemod --write from a terminal to apply the plan.', 2);

// API F7: codemod died on usage before loadGraph could discover — no walk-up. The graph
// positional is optional now; THE one loader resolves arg -> CODEWEB_WS -> nearest .codeweb.
rejectExtra(pos.slice(1), USAGE); // CLI-20: one graph at most; extras are errors, not ignored
const { graph, abs } = loadGraph(pos[0], { usage: USAGE });

const index = buildIndex(graph);

// resolve the cluster to merge + the canonical survivor
let ids, canonical;
if (opp != null) {
  const o = graph.overlaps.find((x) => x.id === opp);
  if (!o) die(`opportunity not found: ${opp}`, 2);
  ids = [...new Set(o.nodes)];
  if (ids.length < 2) die(`opportunity ${opp} has <2 nodes`, 2);
  canonical = chooseCanonical(index, ids);
} else {
  ids = [...new Set(merge.split(',').flatMap((s) => resolveSymbol(graph, s.trim())))];
  if (ids.length < 2) die(`--merge needs >=2 resolved symbols (got ${ids.length})`, ids.length ? 2 : 1);
  if (into != null) {
    // an unresolvable --into must be a hard exit, never used verbatim: a raw string here has no
    // node/label, so canonLabel would be undefined and --write would delete EVERY definition and
    // rewrite loser tokens to the literal text "undefined" (reproduced in the perf-quality review).
    const cands = resolveSymbol(graph, into);
    if (cands.length === 0) die(`--into does not resolve to any node: ${into} — pass a node id or unique label`, 2);
    if (cands.length > 1) die(`--into is ambiguous (${cands.length} nodes): ${cands.join(', ')} — pass a full id`, 2);
    canonical = cands[0];
  } else canonical = chooseCanonical(index, ids);
}
const losers = ids.filter((id) => id !== canonical);
const byId = index.byId;

// projected gate (the SAME oracle simulate-edit is pinned to — one truth)
const after = applyEdit(graph, { kind: 'merge', ids, into: canonical });
const verdict = gateVerdict(graph, after, { exemptExported: false, scope: 'edges-only' });
const projectedGate = { newCycles: verdict.checks.newCycles, lostCallers: verdict.checks.lostCallers.map((l) => l.id), ok: verdict.ok, check: verdict.check };

const deletions = losers.map((id) => { const n = byId.get(id); return { id, file: n.file, range: [n.line, n.line + (n.loc || 1) - 1] }; });
// callers AND importers: a file that only imports a loser still holds a specifier that must be
// rewritten/repointed, or it ships a valid-looking import of a deleted definition.
const rewrites = [...new Set([...callersOf(index, losers), ...importersOf(index, losers)])].sort()
  .map((cid) => { const n = byId.get(cid); return { callerId: cid, file: n?.file ?? null, line: n?.line ?? null }; });
const locReclaimed = losers.reduce((s, id) => s + (byId.get(id)?.loc || 0), 0);
const canonLabel = byId.get(canonical)?.label;

// MCP-07 (T3.1): codemod renames tokens and repoints imports — it never ADDS one. A rewrite site
// outside the canonical's file that holds no import of the canonical or of a loser (it called a
// same-file loser the merge deletes, or reached one with no import at all) would be left calling
// a name that is not in scope. Such sites are listed as `requiresImport`, and --write refuses
// until they are resolved. Package-visible languages need none from the same directory (Go,
// Java/Kotlin); 'global'-scope languages (C/C++, Ruby, PHP, Swift, C#) need none at all.
const requiresImport = (() => {
  const canonFile0 = byId.get(canonical)?.file;
  if (!canonFile0 || !canonLabel) return [];
  const labels = [...new Set([canonLabel, ...losers.map((id) => byId.get(id)?.label).filter(Boolean)])];
  const esc = (t) => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const labelRe = new RegExp(`\\b(?:${labels.map(esc).join('|')})\\b`);
  const importLine = /^\s*(?:import|export|from|use|using|#\s*include)\b|\brequire\s*\(/;
  const root = graph.meta?.root, realRoot = root && existsSync(root) ? realpathOrNull(root) : null;
  const sourceOf = (f) => {
    if (!realRoot || typeof f !== 'string' || isAbsolute(f) || f.split(/[\\/]/).includes('..')) return null;
    if (!existsSync(join(realRoot, f)) || !confinedSourcePath(realRoot, f, { real: true })) return null;
    try { return readFileSync(join(realRoot, f), 'utf8'); } catch { return null; }
  };
  // Without the source on disk, a mapped import edge from the file is the evidence.
  const importedInGraph = (f) => (graph.edges || []).some((e) => e.kind === 'import' && e.from.slice(0, e.from.lastIndexOf(':')) === f && (e.to === canonical || losers.includes(e.to)));
  const dir = (f) => (f.includes('/') ? f.slice(0, f.lastIndexOf('/')) : '');
  const byFile = new Map(), callers = new Set(callersOf(index, losers));
  for (const r of rewrites) {
    const f = r.file;
    if (!f || f === canonFile0 || !callers.has(r.callerId)) continue;
    const scope = langOfPath(f)?.bareScope;
    if (scope === 'global' || ((scope === 'package' || scope === 'namespace') && dir(f) === dir(canonFile0))) continue;
    const src = sourceOf(f);
    const hasImport = src != null ? src.split(/\r?\n/).some((ln) => importLine.test(ln) && labelRe.test(ln)) : importedInGraph(f);
    if (hasImport) continue;
    if (!byFile.has(f)) byFile.set(f, []);
    byFile.get(f).push(r.callerId);
  }
  return [...byFile].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([file, sites]) => ({ file, symbol: canonLabel, from: canonFile0, sites: sites.sort() }));
})();
const plan = { canonical, canonicalLabel: canonLabel, losers, deletions, rewrites, requiresImport, blastRadius: impactOf(index, ids).length, locReclaimed, projectedGate };

// ---- --write: conservative, gated, reversible ------------------------------------------------
let writeResult = null, code = 0;
if (doWrite) {
  const root = graph.meta?.root;
  if (!root || !existsSync(root)) die(`--write needs graph.meta.root on disk (got ${root || 'none'})`, 2);
  if (!projectedGate.ok) { writeResult = { applied: false, reason: 'the pre-flight predicts a regression (new cycle or lost caller) — refusing to write', projectedGate }; code = 1; }
  else if (requiresImport.length) {
    writeResult = { applied: false, reason: `${requiresImport.length} file(s) would call ${canonLabel} without importing it (codemod never adds an import) — add the import(s) listed in requiresImport, re-map, then retry`, requiresImport };
    code = 2;
  } else {
    // a loser whose label differs from the canonical's must have a GLOBALLY-UNIQUE label to rewrite
    // safely (the token unambiguously refers to it); else refuse (never guess — the extractor's rule).
    const labelCount = (lab) => graph.nodes.filter((n) => n.label === lab).length;
    const renameLosers = losers.filter((id) => byId.get(id).label !== canonLabel);
    const ambiguous = renameLosers.filter((id) => labelCount(byId.get(id).label) !== 1);
    if (ambiguous.length) { writeResult = { applied: false, reason: `cannot safely rewrite ambiguous label(s): ${ambiguous.map((id) => byId.get(id).label).join(', ')} — apply by hand`, ambiguous }; code = 2; }
    else {
      const touched = [...new Set([...deletions.map((d) => d.file), ...rewrites.map((r) => r.file).filter(Boolean)])];
      // MCP-06/SEC-01: node.file is graph data. Every read and write goes through the verified
      // REAL root, and a file that is absolute, has a `..` segment, or reaches its target through a
      // symlink is refused before anything is touched. A missing in-root file keeps its old meaning
      // (skipped below).
      const realRoot = realpathOrNull(root);
      if (!realRoot) die(`--write needs graph.meta.root on disk (got ${root})`, 2);
      const fileAt = (f) => join(realRoot, f);
      const untrusted = touched.filter((f) => typeof f !== 'string' || isAbsolute(f) || f.split(/[\\/]/).includes('..')
        || (existsSync(fileAt(f)) && !confinedSourcePath(realRoot, f, { real: true })));
      if (untrusted.length) die(`--write refuses file paths outside graph.meta.root or through a symlink: ${untrusted.join(', ')}`, 2);
      const backup = new Map();
      for (const f of touched) { const p = fileAt(f); backup.set(f, existsSync(p) ? readFileSync(p, 'utf8') : null); }
      const restore = () => { for (const [f, txt] of backup) if (txt != null) writeFileSync(fileAt(f), txt); };
      try {
        // 1) delete loser definition line-ranges (descending per file so indices stay valid)
        const delByFile = new Map();
        for (const d of deletions) { if (!delByFile.has(d.file)) delByFile.set(d.file, []); delByFile.get(d.file).push(d.range); }
        for (const [f, ranges] of delByFile) {
          const p = fileAt(f); const raw = readFileSync(p, 'utf8');
          const eol = raw.includes('\r\n') ? '\r\n' : '\n'; // preserve the file's line ending (no silent CRLF->LF)
          const lines = raw.split(/\r?\n/);
          for (const [s, e] of ranges.slice().sort((a, b) => b[0] - a[0])) lines.splice(s - 1, e - s + 1);
          writeFileSync(p, lines.join(eol));
        }
        // 2) rewrite each rename-loser's label token -> canonical label — but only at positions that
        //    are LIVE CODE under the mask: an occurrence inside a comment is left alone (stale prose
        //    is harmless — it is counted and reported), and an occurrence inside a string/template/
        //    regex literal REFUSES the whole write, because a name that appears in a value can be
        //    load-bearing (dynamic dispatch, lookup keys, log greps) and rewriting OR orphaning it
        //    silently changes behavior. Both masks are column-preserving, so mask indexes address
        //    the raw text directly. Languages without an aligned mask (Ruby) keep the raw rewrite.
        const renameLabels = [...new Set(renameLosers.map((id) => byId.get(id).label))];
        let commentMentions = 0;
        for (const f of touched) {
          const p = fileAt(f); if (!existsSync(p)) continue;
          let txt = readFileSync(p, 'utf8');
          for (const lab of renameLabels) {
            const re = new RegExp(`\\b${lab.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'g');
            const live = maskAligned(f, txt);
            if (live == null) { txt = txt.replace(re, canonLabel); continue; } // no aligned mask for this language
            const values = maskAligned(f, txt, { keepValues: true });
            let out = '', last = 0, m;
            while ((m = re.exec(txt)) !== null) {
              if (live.slice(m.index, m.index + lab.length) === lab) {        // live code -> rewrite
                out += txt.slice(last, m.index) + canonLabel; last = m.index + lab.length;
              } else if (values.slice(m.index, m.index + lab.length) === lab) { // inside a string/regex value
                throw Object.assign(new Error(`"${lab}" appears inside a string/regex literal in ${f} — rewriting it could change behavior; apply by hand`), { refuse: true });
              } else commentMentions++;                                        // inside a comment -> leave stale prose
            }
            txt = out + txt.slice(last);
          }
          writeFileSync(p, txt);
        }
        // 2.5) an import that named a loser now names the canonical — but its module specifier may
        //      still point at the file the definition was just deleted FROM: `import { canon } from
        //      './loser.mjs'` is valid-looking, broken at runtime, and invisible to the structural
        //      gate (bare-name package resolution still finds the survivor elsewhere). Repoint any
        //      relative specifier that resolves to a deletion file (and not to the canonical's own
        //      file) at the canonical's file; refuse when the canonical lives in the importing file
        //      itself — that import must be deleted by hand, not repointed.
        const canonFile = byId.get(canonical)?.file;
        const deletionFiles = new Set(deletions.map((d) => d.file));
        const canonRe = new RegExp(`\\b${canonLabel.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`);
        const specRe = /\bfrom\s+(['"])([^'"]+)\1/;
        for (const f of touched) {
          if (!isJsTs(f)) continue; // finding #11 (review): .mts/.cts importers repoint too
          const p = fileAt(f); if (!existsSync(p)) continue;
          const raw = readFileSync(p, 'utf8');
          const eol = raw.includes('\r\n') ? '\r\n' : '\n';
          let changed = false;
          const lines = raw.split(/\r?\n/).map((ln) => {
            if (!/^\s*(?:import|export)\b/.test(ln) || !canonRe.test(ln)) return ln;
            const sm = specRe.exec(ln);
            if (!sm || !sm[2].startsWith('.')) return ln;                      // bare/package specifier: not ours
            const target = posix.normalize(posix.join(posix.dirname(f), sm[2]));
            if (!deletionFiles.has(target) || target === canonFile) return ln;
            if (canonFile === f) throw Object.assign(new Error(`${f} imports ${canonLabel} from ${sm[2]}, but the canonical now lives in ${f} itself — delete that import by hand`), { refuse: true });
            let spec = posix.relative(posix.dirname(f), canonFile);
            if (!spec.startsWith('.')) spec = './' + spec;
            changed = true;
            return ln.replace(specRe, `from ${sm[1]}${spec}${sm[1]}`);
          });
          if (changed) writeFileSync(p, lines.join(eol));
        }
        // 3) re-extract + gate; revert on regression. The gate treats a fully-deleted node as a
        //    non-regression by design, so additionally assert the canonical itself survived.
        const r = spawnSync(process.execPath, [join(HERE, 'extract-symbols.mjs'), '--', root], { encoding: 'utf8', maxBuffer: 1 << 28 }); // T1.1: the root rides after `--`
        if (r.status !== 0) { restore(); writeResult = { applied: false, reason: `re-extraction failed; reverted` }; code = 1; }
        else {
          const fresh = normalizeGraph(JSON.parse(r.stdout));
          const post = structuralRegressions(graph, fresh);
          if (!fresh.nodes.some((n) => n.id === canonical)) { restore(); writeResult = { applied: false, reason: `canonical ${canonical} missing after re-extract; reverted` }; code = 1; }
          else if (post.newCycles.length || post.lostCallers.length) { restore(); writeResult = { applied: false, reason: 'post-edit gate regressed; reverted', post }; code = 1; }
          else writeResult = { applied: true, filesTouched: touched, commentMentions, reExtractGate: { newCycles: post.newCycles, lostCallers: post.lostCallers, ok: true } };
        }
      } catch (e) { restore(); writeResult = { applied: false, reason: e.refuse ? e.message : `error during write; reverted: ${e.message}` }; code = e.refuse ? 2 : 1; }
    }
  }
}

const payload = { ...plan, write: writeResult };
if (json) { emitJson(payload, code); } else {

console.log(`codeweb codemod: merge ${ids.length} -> keep ${canonical}`);
console.log(`  removes ${losers.length} copy(ies) · ${rewrites.length} caller/importer site(s) to re-check · ~${locReclaimed} LOC · blast radius ${plan.blastRadius}`);
console.log(`  projected: ${projectedGate.ok ? 'PASS — no new cycles; no surviving symbol loses its last caller' : `BLOCK — ${projectedGate.newCycles.length} new cycle(s), ${projectedGate.lostCallers.length} lost caller(s)`}`);
console.log('  (checks cycles + lost callers — stricter than codeweb diff and the CI gate on exports; does not count duplication)');
console.log('  deletions:'); for (const d of deletions) console.log(`    ${d.file}:${d.range[0]}-${d.range[1]}  (${d.id})`);
console.log('  caller/importer sites to re-check (codemod renames tokens and repoints imports — it never ADDS an import):');
for (const r of rewrites) console.log(`    ${r.file}:${r.line}  (${r.callerId})`);
if (requiresImport.length) {
  console.log(`  requires an import codemod will not add (--write refuses until resolved):`);
  for (const q of requiresImport) console.log(`    ${q.file}: import ${q.symbol} from ${q.from}  (${q.sites.join(', ')})`);
}
if (writeResult) console.log(`  write: ${writeResult.applied ? `applied — deleted ${losers.length} definition(s) in ${writeResult.filesTouched.length} file(s); re-extract gate ok (0 new cycles, 0 lost callers). Verify imports at the sites above.` : `NOT applied — ${writeResult.reason}`}`);
else console.log('  (plan-only — --write applies it, and auto-reverts only if the post-edit re-extract regresses; after a successful apply, undo is git\'s job)');
finish(code);
}
