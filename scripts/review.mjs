#!/usr/bin/env node
// codeweb review (F5) — turn a change into a deterministic STRUCTURAL review. Maps changed line
// ranges to the symbols whose body span they touch, then reports the blast radius, domains touched,
// and per-symbol caller counts (review-prioritization). With --before, adds the structural delta
// (new file cycles + symbols that lost all callers — the structuralRegressions subset, NOT the
// overlap delta a refreshed graph can't populate). Read-only, deterministic. Built on graph-ops.
//
// Usage:
//   node review.mjs <graph.json> --changed <file[:s-e],...>   # explicit hunks (file = whole file)
//   node review.mjs <graph.json> --range <gitref>             # derive hunks via git diff --unified=0
//   ... [--before <graph.json>] [--gate] [--json] [--html <file>]
// Exit: 0 ok (advisory), 1 with --gate when a structural regression is present, 2 usage/IO.
//
// NOTE: changed-symbol selection uses the extractor's recorded [line, line+loc-1] span, which is
// best-effort (loc is clamped/brace-matched); it can under-select on truncated bodies. --range path
// maps git paths to the graph root and keeps old-side spans for deletion evidence.

import { scopedCompleteness, PRE_EXISTING_STEP } from './lib/analysis-completeness.mjs';
import { writeFileSync, existsSync } from 'node:fs';
import { reviewImpact, structuralRegressions, roleOf } from './lib/graph-ops.mjs';
import { incrementalOverlap } from './lib/dup-check.mjs'; // F3: duplication-delta in the edit gate
import { loadSimilarIndex } from './lib/similar-index.mjs'; // finding #26: serve the dup-check pool from the map-time sidecar

import { loadReviewBaseline, reviewGitHunks, changeReviewEvidence, boundedReviewEvidence } from './lib/change-review.mjs';
import { changeReviewHtml } from './lib/change-review-html.mjs';
import { hasEvidenceArguments, validateEvidenceArgs, evidenceArgsFromCli } from './lib/evidence-args.mjs';

const USAGE = 'usage: review.mjs <graph.json> (--changed <file[:s-e],...> | --range <gitref>) [--before <graph.json>] [--gate] [--receipt ID --task ID] [--json] [--html <file>]';
import { die, emitJson, finish, loadGraph, parseArgs, rejectExtra } from './lib/cli.mjs';

// finding 24: THE flag loop (lib/cli.mjs parseArgs) — one unknown-flag policy, --help included.
const { opts, pos } = parseArgs(process.argv.slice(2), {
  usage: USAGE,
  flags: {
    receipt: { type: 'string' }, task: { type: 'string' },
    json: { type: 'bool', default: false },
    gate: { type: 'bool', default: false },
    changed: { type: 'string', default: null },
    range: { type: 'string', default: null },
    before: { type: 'string', default: null },
    html: { type: 'string', default: null },
  },
});
const { json, gate, changed, range, before, html } = opts;
const evidenceArgs = evidenceArgsFromCli(opts);
if (hasEvidenceArguments(evidenceArgs)) {
  const problem=validateEvidenceArgs('codeweb_review',{...evidenceArgs,changed,...(range!=null?{range}:{})});
  if(problem) die(problem,2);
}
rejectExtra(pos.slice(1), USAGE); // CLI-20: one graph at most
const graphPath = pos[0];
if (!graphPath || (changed == null && range == null)) die(USAGE, 2);

const { graph, abs } = loadGraph(graphPath); // abs feeds loadSimilarIndex (finding #26)

// build hunks from --changed (explicit) or --range (git)
function parseChanged(csv) {
  const fileRanges = new Map(); // file -> [[s,e]...] | 'whole'
  for (const entry of csv.split(',').map((s) => s.trim()).filter(Boolean)) {
    const ci = entry.indexOf(':');
    if (ci === -1) { fileRanges.set(entry, 'whole'); continue; }
    const file = entry.slice(0, ci), rng = entry.slice(ci + 1);
    if (fileRanges.get(file) === 'whole') continue;
    const m = /^(\d+)-(\d+)$/.exec(rng);
    if (!m) die(`bad range in --changed (want file:start-end): ${entry}`, 2);
    const arr = fileRanges.get(file) || []; arr.push([+m[1], +m[2]]); fileRanges.set(file, arr);
  }
  return [...fileRanges].map(([file, v]) => ({ file, ranges: v === 'whole' ? null : v }));
}
let hunks, baseline = null;
try {
  hunks = range != null ? reviewGitHunks(range, graph.meta?.root) : parseChanged(changed);
  if (before != null) baseline = loadReviewBaseline(before);
} catch (error) { die(error.message, 2); }

const impact = reviewImpact(graph, hunks);
const beforeGraph = baseline;
// AC-41: the hunks ARE the change. Diagnostics in the changed files, in the changed symbols and
// their mapped callers/callees, or new versus --before keep the gate inconclusive; the rest are
// reported as pre-existing limits.
const hunkFiles = new Set(hunks.flatMap((h) => [h.file, h.beforeFile, h.oldFile]).filter((f) => typeof f === 'string'));
let { blocking: incomplete, preExisting } = scopedCompleteness(beforeGraph || null, graph, { changedFiles: hunkFiles, changedSymbols: new Set(impact.changedSymbols), roleOf });
// MCP-11: a gate over a change in which no file is mapped checked nothing — inconclusive, not green.
const mappedFiles = new Set([...graph.nodes.map((n) => n.file), ...Object.keys(graph.meta?.sources || {}),
  ...(beforeGraph ? [...beforeGraph.nodes.map((n) => n.file), ...Object.keys(beforeGraph.meta?.sources || {})] : [])]);
const unmappedChange = gate && hunks.length > 0 && impact.changedSymbols.length === 0 && [...hunkFiles].every((f) => !mappedFiles.has(f))
  ? [...hunkFiles].sort() : null;
if (unmappedChange && !incomplete) {
  incomplete = { status: 'incomplete', cause: 'unmapped-change', diagnosticCount: 0, diagnostics: [], unmappedFiles: unmappedChange,
    nextSteps: ['No changed file is in the map, so the gate checked nothing. Check the paths (relative to the graph root) or refresh the map.'] };
}
let structural = null, hasRegression = false;
if (before != null) {
  const sr = structuralRegressions(baseline, graph);
  structural = sr;
  hasRegression = sr.newCycles.length > 0 || sr.lostCallers.length > 0;
}
// F3: duplication delta — when the target source is readable, body-confirm whether any CHANGED symbol
// now duplicates an existing one (the overlap delta a refreshed graph's overlaps:[] cannot show). A
// new body-confirmed duplication is a regression (fails --gate), closing the prevent-duplication hole.
const root = graph.meta?.root;
// finding #26: serve the pool from the map-time sidecar when it's stamp-fresh; a stale/absent stamp
// yields null and incrementalOverlap runs the live path unchanged (fall back toward correctness). The
// changed symbols always shingle live regardless. Until WS-F #25 regenerates sidecars on refresh, the
// fresh path mostly engages after full maps — byte-identical either way.
const newDuplications = (root && existsSync(root)) ? incrementalOverlap(graph, impact.changedSymbols, { root, similarIndex: loadSimilarIndex(abs) }) : [];
if (newDuplications.length) hasRegression = true;

// F1/API §5: the labeled verdict object — same fields as diff/simulate/codemod, so "the gate"
// names one thing everywhere. Without --before this run can only see duplication; the check
// label says so instead of implying the structural half ran.
const expOf = new Map(graph.nodes.map((n) => [n.id, !!n.exports]));
const verdict = {
  ok: !incomplete && !hasRegression,
  ...(incomplete ? { status: 'inconclusive', analysis: incomplete } : {}),
  check: structural ? 'call-caller-preflight' : 'duplication-only',
  scope: 'full',
  checks: {
    newCycles: structural?.newCycles ?? [],
    lostCallers: (structural?.lostCallers ?? []).map((id) => ({ id, exported: expOf.get(id) || false, exempted: false })),
    newDuplications,
  },
};
const evidence = changeReviewEvidence(graph, baseline, hunks, impact);
const payload = { ...impact, filesChanged: hunks.map((h) => h.file).sort(), structural, newDuplications, verdict, ...boundedReviewEvidence(evidence),
  ...(unmappedChange ? { summary: `inconclusive: no changed file is mapped (${unmappedChange.join(', ')})` } : {}) };
payload.analysis.checkStatus = {
  cycles: incomplete ? 'incomplete' : structural ? 'evaluated' : 'not-evaluated',
  lostCallers: incomplete ? 'incomplete' : structural ? 'evaluated' : 'not-evaluated',
  duplication: root && existsSync(root) ? 'bounded-source-check' : 'not-evaluated',
  behavior: 'not-evaluated',
};
if (incomplete) {
  payload.analysis.completeness = incomplete;
  payload.analysis.status = 'incomplete';
  payload.analysis.reasons.push(incomplete.nextSteps[0]);
}
if (preExisting) payload.analysis.preExistingLimits = preExisting;
payload.analysis.nextSteps = [
  ...(incomplete ? incomplete.nextSteps.slice(0, 1) : []),
  ...(preExisting?.diagnosticCount ? [PRE_EXISTING_STEP] : []),
  ...(!structural ? ['Pass before (CLI: --before) with a pre-edit graph to check cycles and lost callers.'] : []),
  'Duplication uses capped mapped bodies; inspect unavailable source and run relevant tests.',
];
const code = incomplete ? 2 : (gate && hasRegression) ? 1 : 0;
if (hasEvidenceArguments(evidenceArgs)) {
  const { evidenceReview } = await import('./lib/evidence-service.mjs');
  payload.evidence = await evidenceReview(abs, graph, {...evidenceArgs,beforePath:before,beforeGraph});
}

if (html) {
  try { writeFileSync(html, changeReviewHtml({ ...payload, ...evidence, analysis: { ...payload.analysis, unavailableFiles: evidence.analysis.unavailableFiles, unmappedFiles: evidence.analysis.unmappedFiles } })); }
  catch (error) { die(`cannot write HTML review: ${error.message}`, 2); }
}
if (json) { emitJson(payload, code); } else {

console.log(`codeweb review: ${impact.changedSymbols.length} changed symbol(s) across ${payload.filesChanged.length} file(s)`);
console.log(`  analysis: ${payload.analysis.status} — ${payload.analysis.scope}`);
for (const reason of payload.analysis.reasons) console.log(`    ${reason}`);
console.log(`  domains touched: ${impact.domainsTouched.join(', ') || '(none)'}`);
console.log(`  blast radius: ${impact.blastRadius.count} transitive dependent(s)`);
if (impact.callerCounts.length) {
  console.log('  highest-fan-in changed symbols (review first):');
  for (const c of impact.callerCounts.slice(0, 8)) console.log(`    ${c.callers} caller(s)  ${c.id}`);
}
if (structural) {
  if (structural.newCycles.length || structural.lostCallers.length) {
    console.log('  STRUCTURAL REGRESSIONS:');
    if (structural.newCycles.length) console.log(`    x ${structural.newCycles.length} new file cycle(s): ${structural.newCycles.map((c) => c.join('+')).join(', ')}`);
    if (structural.lostCallers.length) console.log(`    x ${structural.lostCallers.length} symbol(s) lost all callers: ${structural.lostCallers.join(', ')}`);
  } else if (!incomplete) console.log('  structural: ok — no new cycles or lost-caller regressions vs --before');
}
if (newDuplications.length) {
  console.log(`  NEW DUPLICATION (body-confirmed) — ${newDuplications.length}:`);
  for (const d of newDuplications) console.log(`    x ${d.id} duplicates ${d.dupOf} (${(d.sim * 100).toFixed(0)}%)`);
}
// CLI-28: a step already printed as a reason above is not repeated.
for (const step of payload.analysis.nextSteps) if (!payload.analysis.reasons.includes(step)) console.log(`  analysis: ${step}`);
if (payload.evidence) {
  const { renderEvidence } = await import('./lib/evidence-service.mjs');
  console.log(renderEvidence(payload.evidence));
}
finish(code);
}
