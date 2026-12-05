import { sha1 } from './hash.mjs';
// Known extraction omissions, not a claim that an unflagged graph is complete.
// Samples are bounded independently of the exact diagnostic count. Evidence is
// masked code only: string/comment contents must never enter diagnostics.
export const DIAGNOSTIC_CAP = 20;
export const TOOL_DIAGNOSTIC_CAP = 3;

// AC-41: every diagnostic, uncapped, is also indexed per file as [code, line, key]. The key hashes
// code + masked evidence, so a diagnostic keeps its identity when an edit above it shifts lines.
// Samples stay capped for answers; the index is what change-scoped completeness compares.
export const diagnosticKey = (code, evidence) => sha1(`${code}\0${evidence ?? ''}`).slice(0, 12);
export const indexEntry = (code, line, evidence) => [code, line, diagnosticKey(code, evidence)];
// Answers carry the bounded summary; the uncapped per-file index stays in the graph file.
export const analysisSummary = (a) => { if (!a) return a; const { files, ...summary } = a; return summary; };
// T2.5 (CLI-04): the stable completeness summary every map result carries (`run.mjs --json`,
// the stdout banner, doctor). recallLimitCount counts the uncapped per-file index when present.
export function mapAnalysisSummary(a) {
  if (!a || typeof a.status !== 'string') return { status: 'unknown', diagnosticCount: null, recallLimitCount: null };
  const entries = a.files && typeof a.files === 'object' ? Object.values(a.files).flat() : (a.diagnostics || []).map((d) => [d?.code]);
  return { status: a.status, diagnosticCount: a.diagnosticCount ?? 0, recallLimitCount: entries.filter((e) => RECALL_LIMIT_CODES.has(e?.[0])).length };
}
// One wording for the map's "incomplete" notice (AC-41: gates block only on limits a change touches).
export const NOT_BLOCKING_NOTE = 'pre-existing limits do not block gates';
export const incompleteNotice = (n) => `analysis incomplete (${n} limit${n === 1 ? '' : 's'} — see graph.meta.analysis.diagnostics; ${NOT_BLOCKING_NOTE})`;
export const INCOMPLETE_STEP = 'Analysis incomplete: declarations or usage targets may be missing or ambiguous. Inspect the diagnostic locations and their consumers in source; do not accept this graph as a clean gate.';

export function sameLineDeclarations(masked, file) {
  let count = 0;
  const diagnostics = [], index = [];
  const lines = masked.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    // Only statement declarations. Assigned/named function expressions, callbacks,
    // object properties and class methods are deliberately outside this detector.
    // Arrow parameter lookahead is capped; this is containment, not a general parser.
    const declarations = /\b(?:(?:export\s+)?(?:default\s+)?(?:async\s+)?function\b\s*\*?\s*[A-Za-z_$][\w$]*|(?:export\s+)?(?:default\s+)?(?:abstract\s+)?class\s+[A-Za-z_$][\w$]*|(?:export\s+)?(?:const|let|var)\s+[A-Za-z_$][\w$]*\s*=\s*(?:async\s*)?(?:function\b|\([^;]{0,4096}?\)\s*=>|[A-Za-z_$][\w$]*\s*=>))/g;
    for (const match of line.matchAll(declarations)) {
      const prefix = line.slice(0, match.index).trimEnd();
      if (!prefix) continue; // the supported line-leading declaration
      // A declaration follows a statement/block, not an expression operator.
      // `export` is also an unambiguous declaration marker after an import.
      if (!/[;{}]$/.test(prefix) && !(match[0].startsWith('export ') && /^\s*import\b/.test(prefix))) continue;
      count++;
      const evidence = line.slice(Math.max(0, match.index - 40), match.index + 120).trim();
      index.push(indexEntry('unsupported-same-line-declaration', i + 1, evidence));
      if (diagnostics.length < DIAGNOSTIC_CAP) diagnostics.push({
        code: 'unsupported-same-line-declaration', file, line: i + 1,
        column: match.index + 1, evidence,
      });
    }
  }
  return { count, diagnostics, file, index };
}

export function extractionAnalysis(parts) {
  const count = parts.reduce((n, p) => n + p.count, 0);
  const files = new Map();
  for (const p of parts) {
    if (!p.count || !p.file || !p.index) continue;
    if (!files.has(p.file)) files.set(p.file, []);
    files.get(p.file).push(...p.index);
  }
  for (const list of files.values()) list.sort((x, y) => x[1] - y[1] || (x[0] < y[0] ? -1 : x[0] > y[0] ? 1 : x[2] < y[2] ? -1 : x[2] > y[2] ? 1 : 0));
  return {
    status: count ? 'incomplete' : 'no-known-incompleteness',
    diagnosticCount: count,
    diagnostics: parts.flatMap((p) => p.diagnostics).slice(0, DIAGNOSTIC_CAP),
    ...(count ? { files: Object.fromEntries([...files.keys()].sort().map((f) => [f, files.get(f)])) } : {}),
  };
}

// Include BOTH snapshots: a repaired after-map cannot validate an incomplete baseline.
export function incompleteAnalysis(...graphs) {
  const parts = graphs.map((g, i) => ({ analysis: g?.meta?.analysis, snapshot: graphs.length > 1 ? (i === 0 ? 'before' : 'after') : 'current' }))
    .filter(({ analysis }) => analysis?.status === 'incomplete');
  if (!parts.length) return null;
  const count = parts.reduce((n, { analysis }) => n + (analysis.diagnosticCount || analysis.diagnostics?.length || 0), 0);
  const samples = parts.flatMap(({ analysis, snapshot }) => (analysis.diagnostics || []).map((d) => ({ ...d, snapshot })));
  // Retain a sample from each incomplete snapshot before filling the compact answer budget.
  const diagnostics = parts.flatMap(({ analysis, snapshot }) => analysis.diagnostics?.[0] ? [{ ...analysis.diagnostics[0], snapshot }] : []);
  for (const d of samples) {
    if (diagnostics.length >= TOOL_DIAGNOSTIC_CAP) break;
    if (!diagnostics.some(p => p.snapshot === d.snapshot && p.file === d.file && p.line === d.line && p.column === d.column && p.code === d.code)) diagnostics.push(d);
  }
  return {
    status: 'incomplete',
    diagnosticCount: count, diagnostics,
    ...(count > diagnostics.length ? { omittedDiagnostics: count - diagnostics.length } : {}),
    nextSteps: [INCOMPLETE_STEP, ...(count > diagnostics.length ? ['Inspect each saved graph.meta.analysis.diagnostics for additional stored samples; the count remains uncapped.'] : [])],
  };
}

// Informational answers remain useful on a partial map. Machine consumers must receive
// the same typed limit on both transports; a valid partial answer is not a transport error.
export function qualifyInformation(payload, graph) {
  const completeness = incompleteAnalysis(graph);
  if (!completeness) return payload;
  payload.analysis = {
    scope: 'mapped-graph', freshness: payload.stale ? 'stale' : 'unknown',
    ...payload.analysis, status: 'incomplete', completeness,
  };
  const omitted = completeness.diagnosticCount - completeness.diagnostics.length;
  if (omitted > 0) payload.analysis.omitted = { ...payload.analysis.omitted, diagnostics: omitted };
  if (payload.summary && !/analysis incomplete/i.test(payload.summary)) payload.summary += ' — analysis incomplete; mapped results only';
  return payload;
}

// ---- AC-41 (CHARTER R2): completeness scoped to the change ----------------------------------------
// A decision gate is inconclusive only when a diagnostic is NEW in the after snapshot (keyed by file,
// code and masked evidence), lies in a changed file, or lies in a changed symbol or one of its mapped
// callers/callees. A diagnostic present in both snapshots outside that scope is a pre-existing limit:
// counted and shown, never blocking (unless the caller opts into onIncomplete:'fail'). Generated/
// vendored files never block. A dropped bare call (ambiguous, or T3.1's unresolved identifier or
// broken import) is a recall limit while it PERSISTS outside the changed symbols; one that is new,
// gone (removed or resolved) or inside a changed symbol's span blocks, because the change added or
// removed a call the gate cannot see — `delg/`: deleting a still-called definition makes its
// caller's call a NEW unresolved identifier.
export const RECALL_LIMIT_CODES = new Set(['ambiguous-call-target', 'unresolved-identifier', 'unresolved-import']);
const EXCLUDED_ROLES = new Set(['generated', 'vendored']);
export const PRE_EXISTING_SAMPLE_CAP = 5;
export const PRE_EXISTING_STEP = 'Pre-existing analysis limits lie outside this change and do not block it. Inspect them before relying on the map in those files.';
const UNINDEXED_STEP = 'A snapshot predates the per-file diagnostic index, so some diagnostic locations are unknown. Rebuild both snapshots with this version.';

// Every diagnostic location a graph records, with the capped samples' column/evidence attached.
function diagnosticEntries(graph, snapshot) {
  const a = graph?.meta?.analysis;
  if (!a || a.status !== 'incomplete') return { entries: [], unindexed: 0 };
  const samples = (a.diagnostics || []).filter((d) => d && typeof d.file === 'string');
  if (a.files && typeof a.files === 'object') {
    const sampleAt = new Map(samples.map((d) => [`${d.file}\0${d.line}\0${d.code}`, d]));
    const entries = [];
    for (const [file, list] of Object.entries(a.files)) {
      for (const [code, line, key] of list || []) {
        const s = sampleAt.get(`${file}\0${line}\0${code}`);
        entries.push({ code, file, line, key, snapshot, ...(s?.column != null ? { column: s.column } : {}), ...(s?.evidence != null ? { evidence: s.evidence } : {}) });
      }
    }
    return { entries, unindexed: 0 };
  }
  // A graph built before the index: only the capped samples carry locations.
  const entries = samples.map((d) => ({ ...d, key: diagnosticKey(d.code, d.evidence), snapshot }));
  return { entries, unindexed: Math.max(0, (a.diagnosticCount ?? samples.length) - entries.length) };
}

const outKey = (graph, mapId = (id) => id) => {
  const out = new Map();
  for (const e of graph?.edges || []) {
    if (!out.has(e.from)) out.set(e.from, []);
    out.get(e.from).push(`${e.kind}>${mapId(e.to)}`);
  }
  for (const [id, list] of out) out.set(id, list.sort().join('\n'));
  return out;
};

/**
 * What changed between two snapshots, from the graphs alone (diff, the MCP fast path, simulate):
 * files whose content hash differs or that exist on one side only, plus symbols that were added,
 * removed, or changed kind/span/signature/complexity/exports or their own outgoing edges. A line
 * shift alone does not mark a symbol changed. Files of changed symbols count as changed files.
 * T2.6: `renamed` ([{from,to}] symbol ids) and `fileMap` (before file -> after file) pair moved
 * symbols and files with their new names, so a move with unchanged content changes nothing.
 */
export function changeScope(before, after, { renamed = [], fileMap = new Map() } = {}) {
  const changedFiles = new Set(), changedSymbols = new Set();
  const sb = before?.meta?.sources, sa = after?.meta?.sources;
  const toAfterFile = (f) => fileMap.get(f) || f;
  if (sb && sa) {
    const fromAfterFile = new Map([...fileMap].map(([b, a]) => [a, b]));
    for (const f of Object.keys(sa)) {
      const bf = fromAfterFile.get(f) || f;
      if (!sb[bf] || sb[bf].h == null || sb[bf].h !== sa[f].h) { changedFiles.add(f); if (sb[bf]) changedFiles.add(bf); }
    }
    for (const f of Object.keys(sb)) if (!sa[toAfterFile(f)]) changedFiles.add(f);
  }
  const renameTo = new Map(renamed.map((r) => [r.from, r.to]));
  const toAfterId = (id) => renameTo.get(id) || id;
  const fp = (n, file = n.file) => JSON.stringify([n.kind, file, n.loc, n.locCapped ?? null, n.signature ?? null, n.complexity ?? null, !!n.exports]);
  const bN = new Map((before?.nodes || []).map((n) => [n.id, n])), aN = new Map((after?.nodes || []).map((n) => [n.id, n]));
  const bOut = outKey(before, toAfterId), aOut = outKey(after);
  const paired = new Set();
  for (const [id, b] of bN) {
    const aid = toAfterId(id), a = aN.get(aid);
    paired.add(aid);
    if (!a || fp(b, toAfterFile(b.file)) !== fp(a) || (bOut.get(id) || '') !== (aOut.get(aid) || '')) { changedSymbols.add(id); if (a) changedSymbols.add(aid); }
  }
  for (const id of aN.keys()) if (!paired.has(id)) changedSymbols.add(id);
  for (const id of changedSymbols) changedFiles.add((aN.get(id) || bN.get(id)).file);
  return { changedFiles, changedSymbols };
}

// Spans of the changed symbols and their mapped callers/callees, per file, in one snapshot.
// A <module> node stands for the file's top-level code only: the lines outside every other
// symbol in that file (T2.6), not the whole file.
const spanOf = (n) => [n.line, n.line + (n.locCapped || n.loc || 1) - 1];
function scopeSpans(graph, scopeIds) {
  const spans = new Map();
  let symbolSpans = null; // file -> spans of every non-module symbol, built on first <module> hit
  for (const n of graph?.nodes || []) {
    if (!scopeIds.has(n.id)) continue;
    if (!spans.has(n.file)) spans.set(n.file, []);
    if (n.kind !== 'module') { spans.get(n.file).push(spanOf(n)); continue; }
    if (!symbolSpans) {
      symbolSpans = new Map();
      for (const m of graph.nodes) {
        if (m.kind === 'module') continue;
        if (!symbolSpans.has(m.file)) symbolSpans.set(m.file, []);
        symbolSpans.get(m.file).push(spanOf(m));
      }
    }
    const inner = symbolSpans.get(n.file) || [];
    spans.get(n.file).push({ topLevel: (line) => !inner.some(([s, e]) => line >= s && line <= e) });
  }
  return spans;
}
const inSpans = (list, line) => list.some((sp) => (Array.isArray(sp) ? line >= sp[0] && line <= sp[1] : sp.topLevel(line)));

// Roles come from the nodes the extractor stamped (overrides included); `roleOf` is the path
// heuristic for a file with no nodes, injected by the caller so this module stays a leaf.
const roleIndex = (graph, roleOf) => {
  const roles = new Map();
  for (const n of graph?.nodes || []) if (n.file && n.role && !roles.has(n.file)) roles.set(n.file, n.role);
  return (file) => roles.get(file) || roleOf(file);
};

const sampleOut = ({ key, ...d }) => d;
// T3.1 (ENG-31): the innermost mapped symbol whose span holds a diagnostic, so a blocking location
// names the caller it breaks (`b.js:runB`), not only a line.
function enclosingSymbol(graph, file, line) {
  let best = null;
  for (const n of graph?.nodes || []) {
    if (n.file !== file || n.kind === 'module' || typeof n.line !== 'number') continue;
    const end = n.line + (n.locCapped || n.loc || 1) - 1;
    if (line >= n.line && line <= end && (!best || n.line > best.line || (n.line === best.line && end < best.end))) best = { id: n.id, line: n.line, end };
  }
  return best?.id || null;
}
function pickSamples(items, cap) {
  // Prefer samples that carry evidence, keep one per snapshot first, then fill the budget.
  const ranked = [...items].sort((x, y) => (x.evidence == null) - (y.evidence == null));
  const picked = [];
  for (const snap of ['before', 'after', 'current']) {
    const first = ranked.find((d) => d.snapshot === snap);
    if (first && picked.length < cap) picked.push(first);
  }
  const where = (d) => JSON.stringify([d.file, d.line, d.code, d.evidence ?? null]);
  const seen = new Set(picked.map(where));
  for (const d of ranked) { if (picked.length >= cap) break; if (!seen.has(where(d))) { seen.add(where(d)); picked.push(d); } }
  return picked.map(sampleOut);
}

/**
 * Classify every diagnostic of `before` (may be null: a single-snapshot review) and `after` against
 * a change scope { changedFiles, changedSymbols }. Returns
 *   { blocking: completeness | null, preExisting: limits | null }
 * blocking keeps the incompleteAnalysis shape (status/diagnosticCount/diagnostics/nextSteps) plus
 * `cause`: 'change' when a change-scoped diagnostic blocks, 'pre-existing' when only
 * onIncomplete:'fail' made pre-existing limits block.
 */
export function scopedCompleteness(before, after, { changedFiles = new Set(), changedSymbols = new Set(), onIncomplete = 'warn', roleOf = () => 'product', fileMap = new Map() } = {}) {
  const snapAfter = before ? 'after' : 'current';
  const B = before ? diagnosticEntries(before, 'before') : { entries: [], unindexed: 0 };
  const A = diagnosticEntries(after, snapAfter);
  if (!B.entries.length && !A.entries.length && !B.unindexed && !A.unindexed) return { blocking: null, preExisting: null };
  const changedIds = new Set(changedSymbols);
  const scopeIds = new Set(changedIds);
  for (const g of [before, after]) {
    for (const e of g?.edges || []) {
      // T2.6: an import binds a name; it does not run the imported symbol. The importer's own
      // file is already changed, so an import edge adds no neighbor.
      if (e.kind === 'import') continue;
      if (changedIds.has(e.from)) scopeIds.add(e.to);
      if (changedIds.has(e.to)) scopeIds.add(e.from);
    }
  }
  const spans = { before: scopeSpans(before, scopeIds), after: scopeSpans(after, scopeIds) };
  spans.current = spans.after;
  const own = { before: scopeSpans(before, changedIds), after: scopeSpans(after, changedIds) };
  own.current = own.after;
  const within = (table, d) => !!d && inSpans(table[d.snapshot].get(d.file) || [], d.line);
  const roleA = roleIndex(after, roleOf), roleB = before ? roleIndex(before, roleOf) : roleA;

  // Pair before/after entries per (file, key): exact lines first, then in line order.
  // T2.6: a before-side diagnostic in a renamed file pairs under the file's new name.
  const group = (entries) => {
    const m = new Map();
    for (const d of entries) {
      const file = d.snapshot === 'before' ? fileMap.get(d.file) || d.file : d.file;
      const k = `${file}\0${d.key}`; if (!m.has(k)) m.set(k, []); m.get(k).push(d);
    }
    return m;
  };
  const gB = group(B.entries), gA = group(A.entries);
  const items = []; // { d, state: 'persisting'|'new'|'resolved' }
  for (const k of new Set([...gB.keys(), ...gA.keys()])) {
    const bs = [...(gB.get(k) || [])].sort((x, y) => x.line - y.line), as = [...(gA.get(k) || [])].sort((x, y) => x.line - y.line);
    const freeB = new Set(bs), pairedB = new Map();
    const unpairedA = [];
    for (const a of as) { const m = bs.find((b) => freeB.has(b) && b.line === a.line); if (m) { freeB.delete(m); pairedB.set(a, m); } else unpairedA.push(a); }
    for (const a of unpairedA) { const m = bs.find((b) => freeB.has(b)); if (m) { freeB.delete(m); pairedB.set(a, m); } }
    for (const a of as) items.push({ d: a, before: pairedB.get(a), state: !before ? 'persisting' : pairedB.has(a) ? 'persisting' : 'new' });
    for (const b of freeB) items.push({ d: b, state: 'resolved' });
  }

  const blocking = [], advisory = [];
  let recallLimits = 0, excluded = 0;
  for (const it of items) {
    const { d } = it;
    const role = (d.snapshot === 'before' ? roleB : roleA)(d.file);
    if (EXCLUDED_ROLES.has(role)) { if (it.state !== 'resolved') excluded++; continue; }
    // A recall limit skips `changed-file`: an edit far from a persisting ambiguous call in the same
    // file says nothing about that call (editing its own line changes its key: new + removed).
    const recall = RECALL_LIMIT_CODES.has(d.code);
    const reason = it.state === 'new' ? 'new'
      : !recall && changedFiles.has(d.file) ? 'changed-file'
      : within(own, d) || within(own, it.before) ? 'changed-symbol'
      : recall ? (it.state === 'resolved' ? 'removed' : null)
      : within(spans, d) || within(spans, it.before) ? 'neighbor' : null;
    if (reason) blocking.push({ ...d, reason });
    else if (RECALL_LIMIT_CODES.has(d.code)) recallLimits++; // persisting, outside the change
    else if (it.state !== 'resolved') advisory.push(d);
  }
  const unindexed = B.unindexed + A.unindexed;
  const strict = onIncomplete === 'fail';
  const changeBlocking = blocking.length > 0 || unindexed > 0;
  const allBlocking = strict ? [...blocking, ...advisory.map((d) => ({ ...d, reason: 'pre-existing' }))] : blocking;
  const shownAdvisory = strict ? [] : advisory;

  let blockingOut = null;
  if (allBlocking.length || unindexed) {
    const count = allBlocking.length + unindexed;
    const diagnostics = pickSamples(allBlocking, TOOL_DIAGNOSTIC_CAP).map((d) => {
      const symbol = enclosingSymbol(d.snapshot === 'before' ? before : after, d.file, d.line);
      return symbol ? { ...d, symbol } : d;
    });
    blockingOut = {
      status: 'incomplete', cause: changeBlocking ? 'change' : 'pre-existing',
      diagnosticCount: count, diagnostics,
      ...(count > diagnostics.length ? { omittedDiagnostics: count - diagnostics.length } : {}),
      nextSteps: [INCOMPLETE_STEP, ...(unindexed ? [UNINDEXED_STEP] : []),
        ...(!changeBlocking ? ['on-incomplete is fail: pre-existing limits outside this change block the gate. Use warn to report them without blocking.'] : [])],
    };
  }
  let preExisting = null;
  if (shownAdvisory.length || recallLimits || excluded) {
    const diagnostics = pickSamples(shownAdvisory, PRE_EXISTING_SAMPLE_CAP);
    preExisting = {
      diagnosticCount: shownAdvisory.length,
      files: new Set(shownAdvisory.map((d) => d.file)).size,
      diagnostics,
      ...(shownAdvisory.length > diagnostics.length ? { omittedDiagnostics: shownAdvisory.length - diagnostics.length } : {}),
      recallLimits, excluded,
    };
  }
  return { blocking: blockingOut, preExisting };
}
