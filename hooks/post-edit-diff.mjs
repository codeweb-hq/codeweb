#!/usr/bin/env node
// codeweb PostToolUse hook — structural regression check after an edit.
//
// Reads the PostToolUse payload on stdin. IF the edited file is a source file under a
// `.codeweb/`-mapped target (i.e. /codeweb has been run, leaving `<target>/.codeweb/graph.json`),
// re-extracts that target and compares to the baseline via structuralRegressions(): a NEW file
// dependency cycle, or a symbol that lost ALL its callers, is surfaced to the agent.
//
// Non-blocking by construction: unavailable mapped evidence gets concise recovery
// context and exits 0, so the hook can never block an edit. It is INERT until a target is mapped
// (no `.codeweb/graph.json` up-tree -> no-op), and only checks the edges-only regression subset
// (cycles + lost-callers) — run `scripts/diff.mjs` or re-run /codeweb for the full delta.

import { readFileSync, existsSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join, resolve } from 'node:path';
import { execFileSync } from 'node:child_process';
import { structuralRegressions, regressionsAgainstSummary } from '../scripts/lib/graph-ops.mjs';
import { loadHookBaseline } from '../scripts/lib/hook-baseline.mjs';
import { bump, correlateEdit } from '../scripts/lib/stats.mjs';
import { sameFile } from '../scripts/lib/cli.mjs';
import { hookFileInScope, readHookGraph, hookIssue, formatHookIssue } from '../scripts/lib/hook-evidence.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const EXTRACT = join(HERE, '..', 'scripts', 'extract-symbols.mjs');
import { SRC_RE, SCAN_CACHE_NAME, findTarget } from '../scripts/lib/cli.mjs'; // Spec E: one truth (was a stale local copy missing five languages)
import { safeWritePath, workspaceIsLocal, agentText } from '../scripts/lib/trust.mjs'; // SEC-06: workspace writes never follow a symlink; SEC-02/SEC-03: local maps only, repo strings escaped


// Incremental: THE per-file scan cache (finding 17: one shared name — the hook used its own
// `scan-cache.json` and always ran cold after a map). Same name, same engine flags as run.mjs ->
// the hook rides the map-time warm cache and the stamp tier: a one-file edit costs one stat sweep +
// one file scan (docs/specs/hook-fastpath-floor.md).
// Round 2, finding #18b (WS-H): the child spawn of the extractor is replaced by an IN-PROCESS
// runExtract call (extract-symbols' import is side-effect-free since #40's T-40.3), killing the
// child node boot + the fragment stringify(child)+JSON.parse(hook) across the process boundary.
// The symbol-set delta/splice against the #18a baseline fragment IS runExtract's own machinery
// (WS-D #17's name-delta path) riding the warm SCAN_CACHE_NAME cache — the hook adds ZERO splice/
// invalidation logic of its own, so the in-process fire runs exactly what IE-EQUIVALENCE proved
// byte-identical. (The cache JSON.parse is NOT eliminated — it moves into this process.)
function extractViaSpawn(root, cache) {
  // finding 18/22: the fragment streams back on STDOUT — no pid-named temp file leak.
  return JSON.parse(execFileSync(process.execPath, [EXTRACT, root, '--cache', cache],
    { encoding: 'utf8', maxBuffer: 1 << 28, stdio: ['ignore', 'pipe', 'ignore'] }));
}
// Crash-safety ladder (fail-open, observable): CODEWEB_HOOK_INPROC=0 forces the spawn (the rollback
// lever); any throw from the lazy import or runExtract -> ONE spawn attempt, bumped so the
// divergence is ledger-visible, then (if that throws too) the caller reports unavailable evidence.
async function extractAfter(root, cache, baseline) {
  if (process.env.CODEWEB_HOOK_INPROC === '0') return extractViaSpawn(root, cache); // rollback lever
  try {
    // LAZY import AFTER the findTarget guard — an inert fire must pay nothing (#18a's boot floor).
    const { runExtract } = await import('../scripts/extract-symbols.mjs');
    return (await runExtract({ path: root, cache })).fragment;
  } catch {
    try { bump(baseline, 'hookInprocFallbacks'); } catch { /* stats best-effort */ } // divergence visible
    return extractViaSpawn(root, cache); // one fail-open spawn (may throw -> caller returns null)
  }
}

// Returns a structural regression, a bounded unavailable state, or null for a quiet check.
export async function check(raw) {
  let input; try { input = JSON.parse(raw); } catch { return null; }
  const fp = input?.tool_input?.file_path || input?.tool_input?.filePath;
  if (!fp || !SRC_RE.test(fp)) return null;
  const t = findTarget(fp);
  if (!t) return null;
  // SEC-02: a foreign .codeweb/ is not a baseline: no extraction, no message, no writes into it.
  // The session brief and the pre-edit card already told the agent to rebuild.
  if (!workspaceIsLocal(t.baseline)) return null;
  if (!hookFileInScope(fp, t)) return null;
  const side = loadHookBaseline(t.baseline);
  let baseline;
  if (!side.summary || side.summary.nodeCount == null || !Array.isArray(side.summary.excludedFiles)) {
    try { baseline = readHookGraph(t, side.graphBytes); } catch { return hookIssue(t, 'invalid-map'); }
    if (!baseline.nodes.length) return hookIssue(t, 'empty-map');
    if (baseline.meta?.analysis?.status === 'incomplete') return hookIssue(t, 'incomplete-map');
    const rel = resolve(fp).slice(t.root.length + 1).replace(/\\/g, '/');
    const nodes = baseline.nodes.filter((n) => n.file === rel);
    if (nodes.length && nodes.every((n) => n.role === 'generated' || n.role === 'vendored')) return null;
  } else {
    const rel = resolve(fp).slice(t.root.length + 1).replace(/\\/g, '/');
    if (side.summary.excludedFiles?.includes(rel)) return null;
    if (side.summary.nodeCount === 0) return hookIssue(t, 'empty-map');
    if (side.summary.analysisIncomplete) return hookIssue(t, 'incomplete-map');
  }
  const cache = join(dirname(t.baseline), SCAN_CACHE_NAME);
  let after;
  try { after = await extractAfter(t.root, cache, t.baseline); } catch { return hookIssue(t, 'extraction-failed'); }
  if (!after) return hookIssue(t, 'extraction-failed');
  if (after.meta?.analysis?.status === 'incomplete') return hookIssue(t, 'incomplete-extraction');
  // Round 2, finding #18a: the map-time sidecar carries the baseline's cycle keys + caller
  // counts, so the before side needs NO JSON.parse of the multi-MB graph and NO
  // normalizeGraph/fileCycles/buildIndex recompute. Seam matrix (all fail-open): graph.json
  // missing -> findTarget already returned null above (no new seam); sidecar missing/stale/
  // corrupt x graph valid -> the legacy path below, sharing the bytes the hash check already
  // read (one read); sidecar valid x graph tampered under a matching stamp -> sidecar consumed —
  // CORRECT: it snapshots map-time truth where the legacy path would parse the tampered file;
  // both corrupt -> mapped unavailable context, still exit 0.
  let reg;
  if (side.summary) {
    reg = regressionsAgainstSummary(side.summary, after);
  } else {
    reg = structuralRegressions(baseline, after);
  }
  if (!reg.newCycles.length && !reg.lostCallers.length) return null;
  return { root: t.root, ...reg };
}

// RETENTION R4: surface each regression ONCE per baseline. The old behavior re-flagged the same
// accepted/deferred tradeoff on every subsequent edit to the target, indefinitely — and repeated
// identical warnings train dismissal, killing the channel for the one real catch. A small
// sidecar (.codeweb/flagged.json) records the flagged keys against the baseline graph's
// mtime+size stamp; a re-map or refresh changes the stamp and resets the memory. Fail-open in
// the NOISY direction: a sidecar error keeps the warning (never hides a fresh regression).
export function dedupeFlags(baselinePath, out) {
  try {
    const st = statSync(baselinePath);
    const cur = { m: st.mtimeMs, s: st.size };
    const p = join(dirname(baselinePath), 'flagged.json');
    let doc = null; try { doc = JSON.parse(readFileSync(p, 'utf8')); } catch { /* first flag */ }
    const known = doc && doc.baseline?.m === cur.m && doc.baseline?.s === cur.s ? new Set(doc.keys || []) : new Set();
    const keyOfCycle = (c) => 'cycle:' + [...c].sort().join('|');
    const keys = [...out.newCycles.map(keyOfCycle), ...out.lostCallers.map((id) => 'lost:' + id)];
    const fresh = new Set(keys.filter((k) => !known.has(k)));
    for (const k of keys) known.add(k);
    safeWritePath(p, JSON.stringify({ baseline: cur, keys: [...known].sort() }));
    if (!fresh.size) return null; // everything here was already surfaced against this baseline
    return {
      ...out,
      newCycles: out.newCycles.filter((c) => fresh.has(keyOfCycle(c))),
      lostCallers: out.lostCallers.filter((id) => fresh.has('lost:' + id)),
    };
  } catch { return out; }
}

function format(out) {
  if (out.status === 'unavailable') return formatHookIssue(out);
  // SEC-03: the root, the cycle's file names and the symbol ids are repository data.
  const lines = [`[codeweb] ⚠ structural regression after edit (target: ${agentText(out.root, { max: 400 })}):`];
  for (const c of out.newCycles) lines.push(`  new dependency cycle: ${c.map((f) => agentText(f)).join(' <-> ')}`);
  for (const id of out.lostCallers) lines.push(`  ${agentText(id, { max: 240 })} lost all callers (now uncalled)`);
  lines.push('  (call-caller preflight — stricter than the CI gate, which exempts exported symbols)');
  lines.push('  -> full verdict: codeweb_diff (agents) or codeweb diff; /codeweb re-maps.');
  return lines.join('\n');
}

// Execute as a hook only when run directly (not when imported by tests). check() is async now
// (#18b's lazy in-process extraction), so the guard runs it in an async IIFE and awaits it.
if (process.argv[1] && sameFile(process.argv[1], fileURLToPath(import.meta.url))) {
  (async () => {
    let raw = '';
    try { raw = readFileSync(0, 'utf8'); } catch { /* no stdin */ }
    let out = null;
    try { out = await check(raw); } catch { /* fail-open */ }
    try {
      const fp = JSON.parse(raw)?.tool_input?.file_path || JSON.parse(raw)?.tool_input?.filePath;
      const t0 = fp && SRC_RE.test(fp) && findTarget(fp);
      const t = t0 && workspaceIsLocal(t0.baseline) ? t0 : null; // SEC-02: no receipts in a foreign workspace
      // R4: dedupe BEFORE the ledger so regressionsFlagged counts fresh flags, not repeats.
      if (out && t && out.status !== 'unavailable') { try { out = dedupeFlags(t.baseline, out); } catch { /* keep the warning */ } }
      if (t) {
        bump(t.baseline, 'postEditChecks');
        if (out && out.status !== 'unavailable') bump(t.baseline, 'regressionsFlagged', out.newCycles.length + out.lostCallers.length);
        // advice-followed correlation: did this edit touch a caller file the last card warned about?
        const rel = resolve(fp).slice(t.root.length + 1).replace(/\\/g, '/');
        correlateEdit(t.baseline, rel);
      }
    } catch { /* receipt only */ }
    if (out) {
      const msg = format(out);
      // API F10 (AGT-F9a): ONE channel. The structured additionalContext is what Claude Code
      // renders; stderr is only the fallback when that write fails — the same warning used to
      // arrive twice (stderr + context), reading as two findings.
      try {
        process.stdout.write(JSON.stringify({
          hookSpecificOutput: { hookEventName: 'PostToolUse', additionalContext: msg },
        }) + '\n');
      } catch { try { process.stderr.write(msg + '\n'); } catch { /* ignore */ } }
    }
    process.exit(0); // ALWAYS non-blocking
  })();
}
