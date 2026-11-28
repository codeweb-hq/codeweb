#!/usr/bin/env node
// codeweb MCP server — stdio transport, newline-delimited JSON-RPC 2.0, zero-dependency. Exposes
// codeweb's structural queries as MCP tools an agent can call mid-task. Each tools/call shells out
// to the tested CLI artifact (what ships is what's tested).
//
// Agent-efficiency contract (the token flip):
//   - `graph` is OPTIONAL everywhere: explicit arg > CODEWEB_WS > nearest `.codeweb/graph.json`
//     walking up from cwd. A missing graph returns an ACTIONABLE error naming codeweb_map.
//   - Responses are BUDGETED by default: list-heavy tools get a per-tool default limit (top-N by
//     relevance + explicit `more.remaining`); pass `full: true` (or an explicit limit) to override.
//     A budgeted call answers in ~1-2k tokens where the old behavior could exceed an entire context.
//   - codeweb_map builds/rebuilds the graph so the loop never dead-ends on "graph not found".
//
// CRITICAL: stdout carries ONLY JSON-RPC messages (one per line). Any stray write to stdout
// corrupts the stream for the client, so stdout stays pure. stderr is SILENT by default; the opt-in
// CODEWEB_MCP_TRACE=1 emits one NDJSON queue event per line on stderr (start/end/kill/skip-
// autorefresh) for by-mechanism scenario assertions — free-form on stderr, so it cannot corrupt the
// protocol, and every trace write is try/catch-guarded (a client may close stderr — the #29 lesson).

import { createInterface } from 'node:readline';
import { readFileSync, existsSync, statSync } from 'node:fs';
import { dirname, join, resolve, basename, isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';
import { normalizeGraph, resolveSymbol, suggestSymbols, findingBuckets, bucketsLine } from './lib/graph-ops.mjs';
import { readHistory } from './lib/history.mjs'; // RETENTION R1/R8: the brief's progression tail
import { loadNarration } from './lib/narration.mjs'; // AI-IDEAS 3: agent-written notes, provenance-labeled
import { diffGraphs } from './lib/diff-core.mjs'; // #33: the codeweb_diff comparison, served in-process
import { runQuery } from './lib/query-core.mjs';
import { findSymbols } from './lib/find-core.mjs';
import { buildBrief } from './lib/brief-core.mjs';
import { buildCards } from './lib/explain-core.mjs'; // finding 20: explain's card assembler, in-process
import { buildContextPack } from './lib/context-core.mjs'; // finding 20: context-pack's assembler, in-process
import { qualifyInformation, analysisSummary } from './lib/analysis-completeness.mjs';
import { bump, attachActivity, receiptPayload } from './lib/stats.mjs';
import { sourceReader, editDistance, graphNotFound, sameFile, speakUsage } from './lib/cli.mjs';
import { BANDS, BODY_LINE_CAP } from './lib/shingles.mjs';
import { hasEvidenceArguments, validateEvidenceArgs, evidenceCliArgs } from './lib/evidence-args.mjs';
import { TOOL_SPECS, QUERY_TOOL_SPECS, EVIDENCE_SECTIONS } from './lib/tool-specs.mjs'; // D1: THE tool-interface manifest
import { argumentProblem, crossArgumentProblem } from './lib/arg-schema.mjs'; // MCP-02/MCP-18: validation reads the published schema + RULES
import { discoverGraph, discoverUnsupported, NO_GRAPH, cachedGraph, staleOnce, useAllowedRoots } from './lib/mcp-graphs.mjs'; // D2: graph serving state
import { allowedRoots, broadImplicitRoot, confineToRoots, trustGraphRoot, safeWrite, symlinkedWorkspaceProblem, workspaceIsLocal, foreignGraphProblem, keyUnavailableProblem } from './lib/trust.mjs'; // MCP-06/MCP-09/SEC-06: where reads and writes may go
import { projectDefault, rootPaths, installDirProblem, unknownProjectProblem, adoptionProblem, adoptedConflictProblem, broadProjectProblem } from './lib/mcp-project.mjs'; // T6.2/PLG-02: the session's project
import { createWorkspaceQueue, queueKeyFor, WRITER_TOOLS } from './lib/mcp-queue.mjs'; // D2: the I1-I7 queue

const HERE = dirname(fileURLToPath(import.meta.url));
const scriptOf = (f) => join(HERE, f);

// serverInfo.version derives from package.json at startup — the ONE version truth — so the MCP
// handshake can never drift from the shipped release again (it sat at 0.1.0 while the product was
// 0.2.0, uncaught because check-consistency didn't look here; it now does).
const PKG_VERSION = (() => {
  try { return JSON.parse(readFileSync(join(HERE, '..', 'package.json'), 'utf8')).version || '0.0.0'; }
  catch { return '0.0.0'; }
})();
const SERVER = { name: 'codeweb', version: PKG_VERSION };
// Protocol negotiation: echo a version we actually support; otherwise answer with our latest.
const PROTOCOLS = new Set(['2024-11-05', '2025-03-26', '2025-06-18']);
const DEFAULT_PROTOCOL = '2025-06-18';
const SPAWN_TIMEOUT_MS = 120_000; // a wedged child must not wedge the whole session

// ---- the project and the allowed roots (T6.2/PLG-02, MCP-09/SEC-11, MCP-06/SEC-01) --------------
// The project (lib/mcp-project.mjs) is the client's first MCP root, else CLAUDE_PROJECT_DIR,
// else the server cwd when it is outside codeweb's install directory. A
// no-argument codeweb_map maps it, graph discovery walks up from it, and relative path arguments
// resolve against it. Every path argument must resolve inside an allowed root: the client's
// declared roots when it sent any, else the project default, plus CODEWEB_ALLOW_PATHS. A default
// that is "/" or the home directory is not allowed implicitly. The same list confines the
// meta.root of a graph that sits outside a .codeweb directory. The operator's CODEWEB_WS workspace
// is configuration, not an argument, so its graph keeps the CLI rule.
let clientRoots = null; // local paths from the client's latest roots/list answer
let adoptedRoot = null; // realpath of the first explicit map target, when nothing else names a project
const currentProject = () => projectDefault({ roots: clientRoots || [], adopted: adoptedRoot });
// What the client itself declared (never the cwd guess): roots, else CLAUDE_PROJECT_DIR.
const declaredDirs = () => (clientRoots && clientRoots.length ? clientRoots
  : [process.env.CLAUDE_PROJECT_DIR].filter(Boolean));
const serverAllowedRoots = () => allowedRoots({ clientRoots, cwd: currentProject().dir });
const operatorGraph = (abs) => !!process.env.CODEWEB_WS && resolve(process.env.CODEWEB_WS, 'graph.json') === abs;
useAllowedRoots((abs) => (operatorGraph(abs) ? null : serverAllowedRoots()));
/** The roots a client declared (local paths or file:// URIs); an empty list falls back to the project default. */
function setClientRoots(list) {
  clientRoots = Array.isArray(list) ? list.map((r) => (String(r).startsWith('file:') ? rootPaths([{ uri: String(r) }])[0] : String(r))).filter(Boolean) : null;
}
// The path-shaped arguments (grep PROP for "Path to" / directories). codeweb_diff's before also
// takes the keywords "prev" and "baseline", which name files beside `after`.
const PATH_ARGS = ['graph', 'rules', 'before', 'after', 'target', 'out'];
// Tools that never read source through meta.root: the receipt and the suppression list.
const ROOT_EXEMPT_TOOLS = new Set(['codeweb_stats', 'codeweb_annotate']);
function confinePathArgs(tool, args) {
  const roots = serverAllowedRoots();
  const project = currentProject().dir;
  const broadCwd = clientRoots && clientRoots.length ? null : (project ? broadImplicitRoot(project) : null);
  const cwd = project || process.cwd();
  const out = { ...args };
  for (const k of PATH_ARGS) {
    if (out[k] == null) continue;
    if (k === 'before' && tool.name === 'codeweb_diff' && (out[k] === 'prev' || out[k] === 'baseline')) continue;
    const c = confineToRoots(out[k], roots, { cwd, name: k, broadCwd });
    if (c.problem) return { problem: currentProject().source === 'adopted' ? adoptedConflictProblem(k, resolve(cwd, out[k]), adoptedRoot) : c.problem };
    out[k] = c.path;
  }
  return { args: out };
}
// SEC-02: the server answers only from a graph this machine built (lib/trust.mjs provenance). A
// committed or copied .codeweb/ is refused by name with the one next step (codeweb_map), so the
// agent remaps instead of reading planted text or failing without a reason. The operator's
// CODEWEB_WS graph is configuration, not discovery, and keeps the CLI rule.
const foreignProblemOf = (abs) => (operatorGraph(abs) || workspaceIsLocal(abs) ? null : keyUnavailableProblem() || foreignGraphProblem(abs));
// A cached graph's refused meta.root, or null (an unreadable graph reports through each tool's own path).
const rootProblemOf = (abs) => { try { return cachedGraph(abs).rootProblem || null; } catch { return null; } };

const INSTRUCTIONS = [
  'codeweb answers structural questions about a mapped repo (graph.json) deterministically — no LLM, ~100ms.',
  'Loop: BEFORE editing a symbol call codeweb_context (bounded edit window) or codeweb_impact (blast radius); codeweb_dependents lists mapped users of it (call+import+inherit+test+ref).',
  'BEFORE editing call codeweb_refresh {baseline:true} once to capture a fresh baseline. AFTER editing call codeweb_diff {before:"baseline", refresh:true} to refresh and verify in one call. Ordinary/automatic refreshes preserve this baseline. Legacy refresh {snapshot:true} then diff {} remains available.',
  'Optional evidence loop: codeweb_context {symbol, captureEvidence:true, task} captures a receipt using an isolated regex snapshot. After editing pass evidenceReceipt and the same task to codeweb_review. Inspect evidence.state separately from verdict; historical pages never imply current currency.',
  'Before WRITING a new function call codeweb_find_similar (does this exist?) and codeweb_placement (where does it belong?).',
  'Before a refactor, codeweb_simulate pre-flights a delete/merge/move; after verifying a finding is wrong, codeweb_annotate suppresses it so it stops resurfacing.',
  'No symbol name yet? codeweb_find turns a concept ("retry backoff") into ranked starting symbols.',
  '`graph` is optional — the server finds the nearest .codeweb/graph.json above the project (your MCP root, else CLAUDE_PROJECT_DIR, else cwd). No graph yet? codeweb_map builds one (~3s for 3k symbols).',
  'No MCP roots and no project directory (Codex)? Make the first call codeweb_map {target: "<absolute project path>"}: that directory becomes the session\'s project and the only allowed root.',
  // API F3: this line used to promise limit/offset paging on EVERY budgeted tool while several
  // silently dropped `offset` (an agent paging risk looped on page 0 forever). Offset is now
  // end-to-end on every list-ranked tool; the exceptions are named instead of implied.
  'Responses are budgeted (top-N + more:{remaining, nextOffset}). Pass full:true for the unabridged list, or limit/offset to page (campaign/reading_order take `budget` instead; deadcode/context cap per tier via limit only).',
].join('\n');

// #29 (T-29.2c): this writes the SERVER's stdout. The mid-session "client closed its read end"
// crash does NOT exist here — the process already inherits lib/cli.mjs:19's process.stdout
// 'error' handler (EPIPE → exit 0) via the :29 import side effect. A second listener would be
// dead code (cli's registers first and exits before a second could run for EPIPE; for non-EPIPE
// errors cli's handler rethrows, masking any later listener). Non-EPIPE stdout errors stay
// fail-fast by design. Scenario S1b pins this guard (and fails if the cli.mjs import is dropped).
const send = (msg) => process.stdout.write(JSON.stringify(msg) + '\n');
const reply = (id, result) => send({ jsonrpc: '2.0', id, result });
const fail = (id, code, message) => send({ jsonrpc: '2.0', id, error: { code, message } });
const errResult = (id, text) => reply(id, { content: [{ type: 'text', text }], isError: true });

// #30/#31/#32 observability: opt-in NDJSON queue trace on stderr for BDD-by-mechanism assertions
// (scenario tests assert event INTERLEAVINGS, not wall-clock). Default off with ZERO stderr writes.
const TRACE = process.env.CODEWEB_MCP_TRACE === '1';
function trace(ev, obj) {
  if (!TRACE) return;
  try { process.stderr.write(JSON.stringify({ ev, ...obj }) + '\n'); } catch { /* client closed stderr */ }
}


// D1: the six query tools' interface lives in lib/tool-specs.mjs — one declaration, two
// transports (query.mjs derives its mode flags from the same specs). Derived, never restated.
const QUERY_KIND = Object.fromEntries(QUERY_TOOL_SPECS.map((s) => [s.name, s.kind]));
// ACTIVATION A7: the tools whose answers are ABOUT structure — vacuous on a 0-symbol map.
const STRUCTURAL_TOOLS = new Set([...Object.keys(QUERY_KIND), 'codeweb_find', 'codeweb_explain', 'codeweb_context']);

// ---- self-healing freshness -------------------------------------------------------------------
// Structural queries answered from a stale map are the trap an agent can't see; annotating helped,
// but the ambient fix is to REFRESH inline (incremental, ~1s) before answering. Scoped to the
// structural tools (refresh preserves domains but drops overlaps, so overlap-consuming advisors
// keep their input). Throttled per graph; CODEWEB_NO_AUTOREFRESH=1 disables; failure -> serve the
// stale answer WITH its stale annotation (never a dead end).
// AC-11: the overlap-INDEPENDENT advisors auto-refresh too — a deletion plan or refactor
// pre-flight from a week-old map is the same trap the orient family already avoids. The
// overlap-CONSUMING advisors (find_similar, campaign, codemod, review) stay out on purpose:
// refresh drops overlaps, so an auto-refresh would destroy exactly the input they answer from —
// they get the stale ANNOTATION (spawnedToolReply) instead, never a silent stale answer.
const AUTOREFRESH_TOOLS = new Set([...Object.keys(QUERY_KIND), 'codeweb_context', 'codeweb_explain', 'codeweb_find', 'codeweb_brief',
  'codeweb_deadcode', 'codeweb_risk', 'codeweb_hotspots', 'codeweb_break_cycles', 'codeweb_reading_order', 'codeweb_simulate', 'codeweb_placement', 'codeweb_fitness']);
const refreshAttempt = new Map(); // abs graph path -> last attempt ms
// #31 (T-31.2): autoRefresh joins the workspace queue as a WRITER — SKIP when the workspace already
// has a writer queued or in-flight (writersPending > 0, read race-free per I7, so an explicit
// codeweb_refresh no longer races it into two concurrent extracts on one scan cache); else enqueue.
// The triggering request ALWAYS serves its stale-but-annotated answer immediately (fire-and-forget,
// never awaited); later requests keep the `stale` annotation until the enqueued writer lands and
// cachedGraph's mtime+size stamp reloads. A queued READER never suppresses it (readers can't supply
// freshness). refreshInFlight is gone (subsumed by writersPending).
function autoRefresh(absGraph) {
  if (process.env.CODEWEB_NO_AUTOREFRESH === '1') return;
  try {
    const entry = cachedGraph(absGraph);
    if (!staleOnce(absGraph, entry)) return;
    const key = dirname(absGraph); // workspace dir — the same key graph tools queue under
    if (wsOf(key).writersPending > 0) { trace('skip-autorefresh', { id: null, tool: 'codeweb_refresh', ws: key, pid: null }); return; }
    const last = refreshAttempt.get(absGraph) || 0;
    if (Date.now() - last < 15_000) return; // one attempt per 15s per graph
    refreshAttempt.set(absGraph, Date.now());
    // id:null -> not client-cancellable; onSettle bumps the receipt on success. 60s kill headroom.
    enqueueChild(null, { kind: 'writer', key, tool: 'codeweb_refresh', bin: scriptOf('refresh.mjs'), argv: ['--', absGraph], stdio: 'ignore', timeoutMs: 60_000,
      onSettle: ({ code }) => { if (code === 0) { try { bump(absGraph, 'autoRefreshes'); } catch { /* receipt only */ } } } });
  } catch { /* stale-but-annotated beats broken */ }
}

// ---- tool table ------------------------------------------------------------------------------
// need: required args. opt: optional args. Both are validated against the inputSchema built from
// PROP below (MCP-02/MCP-18). budget: {arg, flag, value} —
// when the caller passes neither that arg nor full:true, `flag value` is injected (default top-N).
// D1: that INTERFACE data lives in lib/tool-specs.mjs — one declaration, both transports. What
// stays here is BEHAVIOR per tool: argv(a) (CLI FLAGS only — every caller value rides as a flag
// value), pos(a) (positionals after the graph; childArgv puts them behind `--`), input(a)
// (child stdin), queueFrom(a), and the human description — each entry is a function of its spec,
// so budget numbers in the prose template from budget.value and can never drift from the
// injected default. bin resolves from the spec's script name; kind tools default to query.mjs.
const QUERY = scriptOf('query.mjs');
const TOOL_BEHAVIOR = {
  codeweb_callers: (s) => ({ argv: (a) => ['--callers', a.symbol],
    description: `Direct callers (call-edge in-neighbors) of a symbol. For EVERY kind of user (imports, subclasses, tests, refs too) use codeweb_dependents. Budgeted: top ${s.budget.value} by default (full:true for all).` }),
  codeweb_dependents: (s) => ({ argv: (a) => ['--dependents', a.symbol],
    description: `"Who do I break?" — mapped users of a symbol in one answer: the union codeweb_callers cannot see (call + import + inherit + test + ref edges, each tagged by kind). Call BEFORE changing a symbol's contract or signature. Budgeted: top ${s.budget.value} by default (full:true for all).` }),
  codeweb_callees: (s) => ({ argv: (a) => ['--callees', a.symbol],
    description: `Direct callees (the functions a symbol calls). Budgeted: top ${s.budget.value} by default.` }),
  codeweb_impact: (s) => ({ argv: (a) => ['--impact', a.symbol],
    description: `Mapped transitive impact through supported graph edges, plus domains touched. Unmapped or dynamic relationships may be missing; this is source-graph evidence. Call BEFORE editing. Budgeted: summary + top ${s.budget.value} by fan-in (count is the mapped total; full:true for all mapped ids).` }),
  codeweb_cycles: (s) => ({ argv: () => ['--cycles'],
    description: `File-level dependency cycles (circular imports/calls). Budgeted: top ${s.budget.value} by default.` }),
  codeweb_orphans: (s) => ({ argv: () => ['--orphans'],
    description: `Uncalled and unexported symbols (dead-code candidates). Budgeted: top ${s.budget.value} by default; prefer codeweb_deadcode for a confidence-tiered plan.` }),
  codeweb_tests: () => ({ argv: (a) => ['--tests', a.symbol],
    description: 'The tests that exercise a symbol (test-edge in-neighbors). Run the right subset after editing a symbol.' }),
  codeweb_diff: () => ({ queueFrom: (a) => a.after, argv: () => [], pos: (a) => [a.before, a.after],
    description: 'Structural delta + regression verdict between two graph.json snapshots (before vs after an edit): nodes/edges/cycles/overlaps/orphans added & removed, coupling delta, and ok:false with reasons on a regression. The CI gate\'s exact semantics (verdict.check: orphan-gate): a new cycle, a new confirmed duplication, or a NON-EXPORTED symbol newly losing every in-edge — exported ones are listed in verdict, flagged exempt. Call AFTER an edit to gate it. Both args are optional: `after` defaults to the discovered graph, `before` defaults to "prev" (the graph.prev.json that codeweb_refresh {snapshot:true} saves) — so refresh {snapshot:true} then diff {} completes the legacy loop. Prefer before:"baseline", refresh:true after capturing a pre-edit baseline: one queued action refreshes and compares; skipped analysis checks are labeled.' }),
  codeweb_explain: () => ({ argv: () => [], pos: (a) => [a.symbol],
    description: '"Tell me about X before I touch it" in ONE ~1KB card: identity, role, signature, complexity, fan-in/out, tests, blast radius + domains, top-5 callers/callees, and any duplication/pattern findings it belongs to. Start here; drill down with impact/context/callers.' }),
  codeweb_brief: () => ({ argv: () => [],
    description: 'The day-one page for a mapped repo (~2KB): domains with summaries, the most depended-on symbols, entry points, test layout, and known issues (duplications/cycles/orphans). Call FIRST in a new session instead of exploring; then codeweb_find/explain to go deeper.' }),
  codeweb_find: () => ({ argv: () => [], pos: (a) => [a.query],
    description: 'Concept search when you do NOT know the symbol name: free text ("retry handling") -> ranked symbols (identifier/file/domain token match, stemmed, weighted by exports/role/fan-in). Deterministic, no embeddings. Start here when orienting; feed the top id to codeweb_explain.' }),
  // API F5: `full` used to ALSO flip caller rendering to whole bodies (--full-bodies) — two
  // meanings on one switch, so "all callers as windows" was unaskable. `bodies` owns the rendering
  // now; `full` is only the unabridged-list switch, like everywhere else.
  codeweb_context: (s) => ({
    pos: (a) => [a.symbol],
    argv: (a) => [...(a.bodies === 'full' ? ['--full-bodies'] : []), ...(a.window != null ? ['--window', String(a.window)] : [])],
    description: `Bounded edit window for a symbol in ONE call: its body, direct callers as CALL-SITE WINDOWS (±3 lines around each use — the lines that break if the contract changes), callees (location-only), and the impact set. Budgeted: ${s.budget.value} callers by default (full:true for the unabridged lists); bodies:"full" switches callers to whole caller bodies (large).` }),
  codeweb_refresh: () => ({
    argv: (a) => [...(a.snapshot ? ['--snapshot'] : []), ...(a.baseline ? ['--baseline'] : [])],
    description: 'Re-extract the graph from disk (meta.root) so mid-task queries reflect your edits, not a stale snapshot. Incremental; preserves domains, drops stale overlaps. snapshot:true first saves the current graph as graph.prev.json, so codeweb_diff {} can gate the edit against it. Use baseline:true BEFORE editing to refresh and save graph.baseline.json, protected from ordinary/automatic refreshes. Then codeweb_diff {before:"baseline", refresh:true} verifies the edit. baseline:true explicitly replaces any earlier baseline.' }),
  codeweb_find_similar: () => ({
    argv: (a) => a.body ? ['--stdin', ...(a.structural ? ['--structural'] : [])] : ['--signature', a.signature, ...(a.structural ? ['--structural'] : [])],
    input: (a) => a.body || undefined,
    description: `Before writing a function, rank mapped non-test function/method source candidates for comparison with a signature or body snippet (>=${BANDS.low * 100}% similarity; existing bodies limited to first ${BODY_LINE_CAP} lines, candidate uncapped). structural:true uses identifier-normalized shingles. Missing bodies and unmapped code may hide candidates; similarity does not establish equivalent behavior, novelty, or safe reuse. Inspect source and run relevant tests.` }),
  codeweb_placement: () => ({ argv: (a) => ['--calls', a.calls],
    description: 'Where a NEW symbol belongs: given the comma-separated ids/labels it will call, suggests the domain + file by callee gravity, and warns if it duplicates an existing symbol.' }),
  // FORMS F11: limit/full were advertised here but wired to nothing (no budget entry, no CLI
  // flags) — a schema that lies teaches agents to distrust tools/list.
  codeweb_review: () => ({ argv: (a) => ['--changed', a.changed, ...(a.before ? ['--before', a.before] : []), ...(a.gate ? ['--gate'] : [])],
    description: 'Structural review of a change: changed files (comma-separated, optionally file:start-end) -> changed symbols, blast radius, domains, fan-in-ranked review order. With gate:true it FAILS on new body-confirmed duplication even WITHOUT `before`; add `before` (a prior graph.json) to also fail on new cycles / lost call-callers — the full review gate, agent-reachable.' }),
  // FORMS F12: `rules` demoted to optional — the CLI already discovers codeweb.rules.json beside
  // the graph or in cwd; requiring it here made the same call fail one transport over.
  codeweb_fitness: () => ({ argv: (a) => (a.rules ? ['--rules', a.rules] : []),
    description: 'Check the graph against architectural fitness rules (codeweb.rules.json): forbidden-dependency, layering, no-cycles, max-fan-in, max-symbol-loc. Reports violations. `rules` is optional — defaults to codeweb.rules.json beside the graph or in cwd.' }),
  // API F3: risk/break_cycles/hotspots advertised a remainder no offset could fetch — `offset`
  // was silently dropped (the handler forwards it only when the opt list carries it), so a paging
  // agent looped on page 0 forever. offset is now end-to-end (opt list here, --offset in the CLI).
  codeweb_risk: (s) => ({ argv: (a) => [...(a.changed ? ['--changed', a.changed] : []), ...(a.all ? ['--all'] : [])],
    description: `Rank symbols by change-risk (fan-in, fan-out, loc, blast radius, churn); \`changed\` scopes to a comma-separated file list. Budgeted: top ${s.budget.value} by default.` }),
  codeweb_break_cycles: (s) => ({ argv: () => [],
    description: `For each file dependency cycle, the cheapest dependency edge to sever — verified to actually break the cycle. Budgeted: top ${s.budget.value} cycles by default.` }),
  codeweb_deadcode: (s) => ({ argv: (a) => (a.all ? ['--all'] : []),
    description: `Mapped orphan candidates grouped by structural review flags, with source availability, incompleteness and freshness. Deletion safety is not established; unmapped calls may hide use. Budgeted: top ${s.budget.value} per tier by span (totals stay true; full:true for all mapped candidates).` }),
  // FORMS F12: `into` demoted to optional — the CLI picks the canonical survivor itself when
  // --into is omitted; a required field the engine can infer is form friction.
  codeweb_codemod: () => ({ argv: (a) => ['--merge', a.merge, ...(a.into ? ['--into', a.into] : [])],
    description: 'Plan a consolidation merge (report-only): canonical survivor, exact deletions + caller rewrites, LOC reclaimed, and the projected regression-gate verdict. `into` is optional — omitted, the engine picks the canonical survivor. Read-only — does NOT modify source.' }),
  codeweb_hotspots: (s) => ({ argv: (a) => (a.all ? ['--all'] : []),
    description: `Rank symbols by refactoring priority (complexity x fan-in x churn): where to focus first. Budgeted: top ${s.budget.value} with raw components.` }),
  codeweb_campaign: (s) => ({ argv: (a) => (a.all ? ['--all'] : []),
    description: `Ordered optimization candidates (orphan deletions, cycle cuts, duplicate merges), checked in a mapped-graph simulation for new cycles when applied in order. The simulation does not establish runtime safety or behavior. Budgeted: top ${s.budget.value} ROI steps by default (\`budget\` N or full:true for the whole plan).` }),
  // API F4: `scope` without `value` used to be silently DROPPED by argv() — the tool answered
  // the whole-repo question instead of the scoped one (the exact trap the CLI's --scope
  // enumeration hardened against, FORMS F8, resurrected one transport over). The messages speak
  // MCP param names, never CLI flags (API F6).
  codeweb_reading_order: (s) => ({
    argv: (a) => (a.scope && a.value ? ['--scope', a.scope, a.value] : []),
    description: `A foundations-first reading path (depended-upon leaves before orchestrators) to understand a codebase or one scope fast. scope: domain|file|symbol + value narrows it; budget bounds the list (default ${s.budget.value}).` }),
  codeweb_simulate: () => ({
    argv: (a) => a.delete ? ['--delete', a.delete] : a.merge ? ['--merge', a.merge, ...(a.into ? ['--into', a.into] : [])] : ['--move', a.move, '--to', a.to],
    description: 'PRE-FLIGHT an edit without performing it: {newCycles, lostCallers, ok} for a hypothetical delete / merge / move. STRICTER than the CI gate (verdict.check: call-caller-preflight): flags ANY surviving symbol losing its last call-caller, exported or not, and cannot see duplication. Call BEFORE committing to a refactor plan — a doomed edit is discarded for the cost of one call.' }),
  codeweb_annotate: () => ({
    argv: (a) => a.list ? ['--list'] : ['--suppress', a.suppress, ...(a.note ? ['--note', a.note] : [])],
    description: 'Record a FALSE-POSITIVE suppression for a finding (never touches source — writes .codeweb/annotations.json): after you verify a deadcode/duplication finding is wrong, suppress its fingerprint so it stops resurfacing; the finding count reports suppressed separately. list:true shows current suppressions.' }),
  codeweb_stats: () => ({ argv: () => [],
    description: 'The local value receipt: what codeweb actually did in this workspace (pre-edit cards, regressions flagged before landing, queries served), month by month plus lifetime. Local-only counters; nothing leaves the machine.' }),
  codeweb_map: () => ({
    description: 'Build (or rebuild) the codeweb graph for a repo: runs the deterministic pipeline (extract -> cluster -> overlap -> optimize -> report) into <target>/.codeweb. ~3s for a 3k-symbol repo. Call when a query reports "no graph found", or after large changes. Returns the graph path + stats; artifacts include report.html and graph.json.' }),
};
// MCP-18: a tool's cross-argument rules are enforced by the server but cannot ride in the
// published schema (clients reject root combinators), so the description states them.
const TOOLS = TOOL_SPECS.map((s) => {
  const behavior = TOOL_BEHAVIOR[s.name](s);
  return { ...s, bin: s.bin ? scriptOf(s.bin) : undefined, ...behavior,
    description: s.argRulesText ? `${behavior.description} ${s.argRulesText}` : behavior.description };
});

const PROP = {
  captureEvidence: { type: 'boolean', const: true, description: 'Opt in to a task-owned evidence receipt from the isolated native regex snapshot profile; no bodies. Requires task.' },
  task: { type: 'string', pattern: '^[A-Za-z0-9_-]{1,64}$', description: 'Explicit owner ID for evidence capture, review or a historical page; never inferred from the last call.' },
  evidenceReceipt: { type: 'string', pattern: '^[a-f0-9]{64}$', description: 'Immutable local receipt ID returned by context capture.' },
  evidenceResult: { type: 'string', pattern: '^[a-f0-9]{64}$', description: 'Immutable reconciliation result ID; requires parent receipt and section.' },
  evidenceSection: { type: 'string', enum: EVIDENCE_SECTIONS, description: 'Historical receipt page: callers/callees/impact/questions. Result page: added/removed/witnessChanged/questions.' },
  evidenceOffset: { type: 'integer', minimum: 0, maximum: Number.MAX_SAFE_INTEGER, description: 'Historical evidence page offset; follow nextOffset, pages never imply current currency.' },
  graph: { type: 'string', description: 'Path to graph.json. OPTIONAL — defaults to CODEWEB_WS or the nearest .codeweb/graph.json above the project' },
  symbol: { type: 'string', description: 'A node id (file:label) or a bare label' },
  query: { type: 'string', description: 'Free-text concept ("retry backoff", "where is config parsed") — no symbol name needed' },
  before: { type: 'string', description: 'Path to the BEFORE graph.json snapshot. For codeweb_diff, "baseline" selects graph.baseline.json beside after; omitted defaults to "prev" (graph.prev.json, written by codeweb_refresh snapshot:true)' },
  after: { type: 'string', description: 'Path to the AFTER graph.json snapshot. codeweb_diff only: OPTIONAL — defaults to the discovered graph' },
  baseline: { type: 'boolean', description: 'BEFORE editing: refresh, then save graph.baseline.json. Explicitly replaces the previous baseline; ordinary refreshes never overwrite it.' },
  refresh: { type: 'boolean', description: 'Refresh the after graph, then compare in one queued operation. Use before:"baseline" after capturing a baseline BEFORE editing.' },
  snapshot: { type: 'boolean', description: 'First save the current graph as graph.prev.json — the default `before` side for codeweb_diff' },
  signature: { type: 'string', description: 'A candidate function signature to check for existing implementations' },
  body: { type: 'string', description: 'A candidate code snippet (function body) to check for existing implementations' },
  structural: { type: 'boolean', description: 'Match identifier-normalized skeletons (catches renamed/Type-2 clones)' },
  calls: { type: 'string', description: 'Comma-separated ids/labels the new symbol will call (its intended callees)' },
  changed: { type: 'string', pattern: '\\S', description: 'Comma-separated changed files, each optionally file:start-end (whole file if no range)' },
  rules: { type: 'string', description: 'Path to a codeweb.rules.json fitness-rules file. OPTIONAL — defaults to codeweb.rules.json beside the graph or in cwd' },
  merge: { type: 'string', description: 'Comma-separated symbol ids/labels to consolidate (merge)' },
  into: { type: 'string', description: 'The id/label to keep as the canonical survivor of the merge. OPTIONAL — omitted, the engine infers it' },
  gate: { type: 'boolean', description: 'Gate mode: a failed gate returns verdict.ok:false (not isError). Fails on new body-confirmed duplication; with `before`, also on new cycles or lost call-callers' },
  limit: { type: 'integer', minimum: 0, description: 'Max items to return (each tool has a sensible default; full:true disables)' },
  offset: { type: 'integer', minimum: 0, description: 'Skip N items (page through a budgeted list via more.nextOffset)' },
  full: { type: 'boolean', description: 'Return the unabridged result (disables the default budget). Large on big repos.' },
  window: { type: 'integer', minimum: 0, description: 'Context lines around each call site (default 3)' },
  bodies: { type: 'string', enum: ['windows', 'full'], description: 'Caller rendering: "windows" (call-site windows, default) or "full" (whole caller bodies — large)' },
  scope: { type: 'string', enum: ['domain', 'file', 'symbol'], description: 'Scope kind: domain | file | symbol' },
  value: { type: 'string', description: 'The scope value (domain name, file path, or symbol)' },
  budget: { type: 'integer', minimum: 0, description: 'Max steps/symbols to return' },
  target: { type: 'string', description: 'Repo/subdir to map (default: the project: your first MCP root, else CLAUDE_PROJECT_DIR, else the server cwd)' },
  out: { type: 'string', description: 'Output workspace (default: <target>/.codeweb)' },
  all: { type: 'boolean', description: 'Include non-product roles (tests/fixtures/bench/generated) in the ranking; default is product scope with a counted exclusion' },
  delete: { type: 'string', description: 'Symbol id/label to hypothetically delete' },
  move: { type: 'string', description: 'Symbol id/label to hypothetically move' },
  to: { type: 'string', description: 'Destination file for a hypothetical move' },
  suppress: { type: 'string', description: 'The finding fingerprint to suppress (from deadcode/overlap output)' },
  note: { type: 'string', description: 'Why this finding is a false positive (stored with the suppression)' },
  list: { type: 'boolean', description: 'List current suppressions instead of adding one' },
};
// MCP-18: THE inputSchema — what tools/list publishes is what handleToolCall enforces per argument
// (validateToolArgs reads this same object). Every string argument is non-empty and unknown keys
// are refused. The root stays plain — type, properties, required, additionalProperties — because
// the Anthropic API rejects tool schemas with root anyOf/oneOf/allOf and Claude Code drops such a
// tool; cross-argument rules (tool-specs.mjs RULES) are enforced in validateToolArgs and stated in
// the description instead.
// Strings are capped: symbol/query/value and friends are matched in-process (regexes, edit
// distance), so one huge value must not hold the server. body and signature go to a child on stdin
// or argv and stay uncapped.
const STRING_MAX = 8192;
const UNCAPPED = new Set(['body', 'signature']);
const propSchema = (k) => (PROP[k].type === 'string'
  ? { type: 'string', minLength: 1, ...(UNCAPPED.has(k) ? {} : { maxLength: STRING_MAX }), ...PROP[k] }
  : PROP[k]);
const inputSchemaOf = (t) => ({
  type: 'object',
  properties: Object.fromEntries([...t.need, ...(t.opt || [])].map((k) => [k, propSchema(k)])),
  required: t.need,
  additionalProperties: false,
});

// ---- codeweb_map -----------------------------------------------------------------------------
// #11: async with PROGRESS — a big first map used to be a silent black box for its whole
// duration. When the client sends a progressToken (params._meta), each pipeline stage line
// becomes a notifications/progress; the reply lands when the child exits. Other requests keep
// being served meanwhile (JSON-RPC responses may arrive out of order).
const MAP_STAGES = ['extract', 'cluster', 'overlap', 'optimize', 'report'];
// stdin close used to exit(0) immediately; with map now ASYNC that would kill an in-flight
// pipeline (spawnSync clients like the test harness close stdin right after writing). Track
// pending async work and drain it before exiting.
let pendingAsync = 0;
let stdinClosed = false;
const asyncDone = () => { pendingAsync--; if (stdinClosed && pendingAsync <= 0) process.exit(0); };
// ---- per-workspace queue (#30/#31/#32) — lib/mcp-queue.mjs owns the I1-I7 machinery; the
// server wires its lifecycle in: begin() counts pending async work, end() drains toward the
// stdin-close exit. queueKeyFor/WRITER_TOOLS ride the same module (queueKeyFor re-exported
// below for the unit pins).
const { enqueueChild: enqueueRaw, wsOf, inflight } = createWorkspaceQueue({ trace, begin: () => { pendingAsync++; }, end: asyncDone });
// MCP-02: a reply shaper runs in a child's close handler, outside handleMessage's try/catch. A
// throw there would be uncaught and end the server; answer -32603 for that request instead.
const enqueueChild = (id, spec) => enqueueRaw(id, { ...spec, onSettle: (r) => {
  try { spec.onSettle(r); }
  catch (e) {
    trace('internal-error', { id, message: String((e && e.message) || e) });
    if (id !== null && id !== undefined) fail(id, -32603, `internal error: ${String((e && e.message) || e).split('\n')[0]}`);
  }
} });

// ---- codeweb_map -----------------------------------------------------------------------------
function handleMap(id, args, meta) {
  // T6.2/PLG-02: no target means the session's project, never a cwd inside codeweb's install.
  const { dir: project, source } = currentProject();
  if (!args.target && !project) return errResult(id, rootsUnanswered() ? ROOTS_PENDING : unknownProjectProblem());
  // A guessed or variable-supplied project that is "/" or home gets the refusal an explicit target gets.
  if (!args.target && (source === 'cwd' || source === 'CLAUDE_PROJECT_DIR') && broadImplicitRoot(project)) return errResult(id, broadProjectProblem(project, source));
  const target = resolve(args.target || project);
  const declared = declaredDirs();
  const selfMap = installDirProblem(target, { declared }) || (args.out ? installDirProblem(resolve(args.out), { declared, name: 'out' }) : null);
  if (selfMap) return errResult(id, selfMap);
  if (!existsSync(target)) return errResult(id, `target not found: ${target}`); // sync validation stays PRE-enqueue
  if (!args.out && statSync(target).isFile()) {
    return errResult(id, `target is not a directory: ${target}; point target at the containing code directory (for example: target: ".").`);
  }
  const out = resolve(args.out || join(target, '.codeweb'));
  // SEC-06: the agent, not the user, chose `out`. One that names a symlinked .codeweb gets the
  // default rule (refused) rather than the user-chosen --out-dir rule (followed).
  if (args.out && basename(out) === '.codeweb') {
    const linked = symlinkedWorkspaceProblem(out);
    if (linked) return errResult(id, `${linked} Remove the link and map again, or pass out naming a real directory.`);
  }
  const token = meta && meta.progressToken;
  const onStderr = (chunk) => {
    if (token === undefined || token === null) return;
    for (const line of chunk.split('\n')) {
      const m = /^\[run\] ([a-z-]+)$/.exec(line.trim());
      if (m && MAP_STAGES.includes(m[1])) send({ jsonrpc: '2.0', method: 'notifications/progress', params: { progressToken: token, progress: MAP_STAGES.indexOf(m[1]), total: MAP_STAGES.length, message: `stage: ${m[1]}` } });
    }
  };
  const onSettle = ({ code, errBuf }) => {
    if (code !== 0) {
      // RETENTION R11a: an unsupported-language repo fails IDENTICALLY every session with no
      // memory. Leave a marker the NO_GRAPH path reads, so the next session routes straight to
      // the agent fallback instead of hitting the same wall. Best-effort.
      if (/no supported source files/.test(errBuf || '')) {
        try { safeWrite(out, 'unsupported.json', JSON.stringify({ at: new Date().toISOString(), reason: 'no supported source files', hint: 'use the /codeweb agent fallback (agent-based mapping); delete this file to retry codeweb_map' })); } catch { /* marker only (SEC-06: refused in a symlinked workspace) */ }
        // ERRORS.md #2/R2: this is the FIRST MCP error on any unsupported-language or wrong-root
        // repo — say the marker path's own words now instead of a beheaded stderr tail whose only
        // surviving hint was a flag this tool cannot even pass.
        return errResult(id, `codeweb_map found no supported source under ${target} — wrong directory? pass target: <code root>. Non-native language? the /codeweb command's agent fallback maps it by reading. (marker written: codeweb_map will say this until ${join(out, 'unsupported.json')} is deleted.)`);
      }
      // Generic failure: forward stderr from the FIRST [extract]/error line (the extractor leads
      // with its escapes), capped — never the last-3-lines beheading that kept only pipeline
      // frames (ERRORS R2). API F6 rides on top: a child's remedy must be runnable in THIS
      // transport, so the extractor's --allow-empty flag hints translate to MCP-reachable steps.
      const lines = (errBuf || '').trim().split('\n');
      const firstSignal = lines.findIndex((l) => /^\[(extract|run)\]|error/i.test(l.trim()));
      const windowed = lines.slice(Math.max(0, firstSignal), firstSignal < 0 ? lines.length : firstSignal + 12).join('\n')
        .replace(/\(Intentionally sparse target\? --allow-empty writes an empty map\.\)/g,
          '(Intentionally sparse target? Re-map at the code root, or use the /codeweb agent fallback for non-native languages.)')
        .replace(/Pass --allow-empty to proceed with an empty map\./g,
          'Re-map at the code root, or use the /codeweb agent fallback.')
        .replace(/--allow-empty/g, 'the /codeweb agent fallback'); // belt: never leak the flag
      return errResult(id, `codeweb_map failed (exit ${code}):\n${windowed}`);
    }
    if (token !== undefined && token !== null) send({ jsonrpc: '2.0', method: 'notifications/progress', params: { progressToken: token, progress: MAP_STAGES.length, total: MAP_STAGES.length, message: 'done' } });
    const graphPath = join(out, 'graph.json');
    let stats = '', analysis;
    try {
      const g = JSON.parse(readFileSync(graphPath, 'utf8'));
      analysis = analysisSummary(g.meta?.analysis);
      // ACTIVATION A4: same findings vocabulary as every other surface (raw overlap count read
      // as a contradiction next to the triple).
      stats = `${(g.nodes || []).length} symbols, ${(g.edges || []).length} edges, ${(g.domains || []).length} domains — ${bucketsLine(findingBuckets(g.overlaps))}`;
    } catch { stats = 'built (stats unreadable)'; }
    reply(id, { content: [{ type: 'text', text: JSON.stringify({ ok: analysis?.status !== 'incomplete', ...(analysis ? { analysis } : {}), graph: graphPath, summary: `mapped ${target}: ${stats}`, artifacts: { report: join(out, 'report.html'), optimize: join(out, 'optimize.md') } }) }] });
  };
  // map is a WRITER keyed by resolve(out) — two maps on one out serialize; queued readers wait (I2).
  // SEC-06: only a caller-chosen out is passed as --out-dir; the default <target>/.codeweb is vetted
  // as a default, so a committed .codeweb symlink is refused instead of written through.
  enqueueChild(id, { kind: 'writer', key: out, tool: 'codeweb_map', bin: scriptOf('run.mjs'), argv: [...(args.out ? ['--out-dir', out] : []), '--', target], stdio: ['ignore', 'ignore', 'pipe'], timeoutMs: 300_000, onStderr, onSettle });
}

// THE spawned-tool reply shaper (shared by the generic tool path and the #33 diff spawn fallback):
// exit 2 / null → errResult (graph-not-found gains the MCP next step); otherwise the child's JSON.
// API F6: the NO_GRAPH remedy says "pass `graph`…" — a GRAPHLESS tool (diff) has no such param,
// and an agent that obeyed got its argument rejected/ignored. The suffix rides only tools that
// actually take `graph`; graphless children keep their own actionable stderr (which already names
// the missing file and the rebuild command).
const spawnedToolReply = (id, tool, staleInfo) => ({ code, out, errBuf, timedOut }) => {
  if (timedOut) return errResult(id, `tool timed out after ${SPAWN_TIMEOUT_MS / 1000}s`);
  let incompleteResult = false;
  if (code === 2 && out) {
    try { const p = JSON.parse(out); incompleteResult = p.status === 'inconclusive' || p.verdict?.status === 'inconclusive' || p.analysis?.status === 'incomplete'; } catch { /* usage/IO path */ }
  }
  if ((code === 2 && !incompleteResult) || code == null) {
    const text = (errBuf || 'query failed').trim() || 'query failed';
    return errResult(id, /graph not found/.test(text) && !(tool && tool.graphless) ? `${text}\n${NO_GRAPH}` : text);
  }
  // FORMS F1 (belt): an exit-1 child with EMPTY stdout is a die()-style miss, not a result — an
  // empty success here read as "no objections" right before a doomed refactor. Surface stderr.
  if (code === 1 && !(out || '').trim()) return errResult(id, (errBuf || '').trim() || 'tool failed (exit 1, no output)');
  // exit 0 (results) or 1 (found:false / gate-fail) both emit valid JSON on stdout — pass through.
  // AC-11: spawned advisors carry the same staleness honesty the fast paths do — the call-time
  // verdict rides the reply (only when the child didn't already annotate; non-JSON passes through).
  let text = (out || '').trim();
  if (staleInfo && text.startsWith('{')) {
    try {
      const payload = JSON.parse(text);
      if (payload && typeof payload === 'object' && !payload.stale) {
        payload.stale = staleInfo;
        if (typeof payload.summary === 'string') payload.summary += ` — graph is stale for ${staleInfo.count}+ file(s); run codeweb_refresh`;
        text = JSON.stringify(payload);
      }
    } catch { /* non-JSON output: pass through untouched */ }
  }
  reply(id, { content: [{ type: 'text', text }] });
};

// ---- codeweb_diff fast path (#33) ------------------------------------------------------------
// The prescribed refresh→diff loop's last child goes IN-PROCESS: the AFTER side comes from
// cachedGraph (re-stat + reload on mtime/size change — disk truth by mechanism), reusing its cached
// index; the BEFORE side is a fresh parse of the caller's snapshot, deliberately NOT inserted into
// graphCache (its FIFO eviction would drop the hot live graph for a one-shot temp snapshot). I6: it
// AWAITS the after-workspace writerTail first (else a concurrent refresh could hand it pre-refresh
// bytes — reopening #30); it is NOT registered in readersInFlight (ONE live read, rename-atomic-
// safe; the before side is a caller snapshot). It registers a SUPPRESS-ONLY inflight entry (T-34.1):
// no child to kill, but a cancel while it awaits suppresses the reply. Any throw → the spawned
// diff.mjs fallback (a reader job), whose stderr/exit-2 becomes the errResult — never invented text.
function handleDiff(id, args, tool) {
  // AC-9: both args optional — the MCP-only loop closes here. `after` defaults to the discovered
  // graph; `before` defaults to "prev", the graph.prev.json snapshot codeweb_refresh
  // {snapshot:true} writes beside it. A missing snapshot gets an actionable remedy, not a wall.
  const afterPath = args.after || discoverGraph(currentProject().dir);
  if (!afterPath) return errResult(id, NO_GRAPH);
  const afterAbs = resolve(afterPath);
  const beforeArg = args.before || 'prev';
  const beforeAbs = ['prev', 'baseline'].includes(beforeArg) ? join(dirname(afterAbs), `graph.${beforeArg}.json`) : resolve(beforeArg);
  // SEC-02: both sides of a diff must be maps this machine built (the snapshots refresh writes are).
  const foreign = (existsSync(afterAbs) ? foreignProblemOf(afterAbs) : null) || (existsSync(beforeAbs) ? foreignProblemOf(beforeAbs) : null);
  if (foreign) return errResult(id, foreign);
  const afterRootProblem = rootProblemOf(afterAbs); // MCP-06/SEC-01
  if (afterRootProblem) return errResult(id, afterRootProblem);
  // AC-23: refresh+diff is ONE writer job; another workspace writer cannot land
  // between extraction and comparison. Validate/load the baseline in the child after waiting.
  if (args.refresh) return enqueueChild(id, {
    kind: 'writer', key: dirname(afterAbs), tool: tool.name, bin: tool.bin,
    argv: ['--refresh', '--json', '--', beforeArg === 'baseline' ? 'baseline' : beforeAbs, afterAbs],
    stdio: ['ignore', 'pipe', 'pipe'], timeoutMs: SPAWN_TIMEOUT_MS, onSettle: spawnedToolReply(id, tool),
  });
  const key = dirname(afterAbs); // == queueKeyFor(diff) — the after-workspace
  const entry = { kill: () => {}, cancelled: false };
  inflight.set(id, entry);
  pendingAsync++;
  const spawnFallback = () => {
    // hand off to the spawned reader path; keep the work COUNTED across the handoff — no asyncDone
    // runs between this -- and enqueueChild's ++, so stdin-close cannot exit in the gap.
    inflight.delete(id);
    pendingAsync--;
    enqueueChild(id, { kind: 'reader', key, tool: tool.name, bin: tool.bin, argv: ['--json', '--', beforeAbs, afterAbs], stdio: ['ignore', 'pipe', 'pipe'], timeoutMs: SPAWN_TIMEOUT_MS, onSettle: spawnedToolReply(id, tool) });
  };
  const attempt = () => {
    if (entry.cancelled) { inflight.delete(id); asyncDone(); return; } // cancel while awaiting → suppress reply (I5)
    // The snapshot-existence check runs AFTER the writer-tail await (not at call time): a
    // refresh {snapshot:true} queued in the same batch writes graph.prev.json before this runs.
    if (!existsSync(beforeAbs)) {
      inflight.delete(id); asyncDone();
      return errResult(id, beforeArg === 'prev'
        ? `no snapshot at ${beforeAbs} — call codeweb_refresh {snapshot:true} first (it saves the pre-refresh graph there), or pass \`before\` explicitly`
        : beforeArg === 'baseline' ? `no baseline at ${beforeAbs} — call codeweb_refresh {baseline:true} BEFORE editing; a lost pre-edit baseline cannot be reconstructed from edited source`
        : `before graph not found: ${beforeAbs}`);
    }
    let payload;
    try {
      const before = normalizeGraph(JSON.parse(readFileSync(beforeAbs, 'utf8'))); // NOT cached (temp snapshot must not evict the live graph)
      // MCP-06/SEC-01: rename matching reads bodies through before.meta.root — same rule as after.
      const beforeRootProblem = trustGraphRoot(before, beforeAbs, { allowedRoots: operatorGraph(beforeAbs) ? null : serverAllowedRoots() });
      if (beforeRootProblem) { inflight.delete(id); asyncDone(); return errResult(id, beforeRootProblem); }
      const afterEntry = cachedGraph(afterAbs); // re-stats + reloads on mismatch
      payload = diffGraphs(before, afterEntry.graph, { names: { before: basename(beforeAbs), after: basename(afterAbs) }, aIx: afterEntry.index }).payload;
    } catch { return spawnFallback(); }
    reply(id, { content: [{ type: 'text', text: JSON.stringify(payload) }] });
    inflight.delete(id); asyncDone();
  };
  wsOf(key).writerTail.then(attempt, attempt); // I6: await the after-workspace writer tail first
}

// ---- child argv (MCP-01 / SEC-04) --------------------------------------------------------------
// THE one builder for a spawned tool's argv. No caller-chosen string may become a child flag:
// flags (each caller value only ever as a flag's VALUE) come first, then `--`, then positionals —
// the graph as an ABSOLUTE path, then the tool's pos(a) (symbol/query). lib/cli.mjs parseArgs stops
// flag parsing at `--`, so {graph:"--write"} or {symbol:"--help"} stay literal values.
// evidence: the evidence-mode flags; those calls skip budget injection, and context's evidence
// mode carries no rendering flags (context-pack validates them as explicit evidence inputs).
function childArgv(tool, args, graphPath, { evidence = null } = {}) {
  const flags = [], pos = [];
  if (graphPath) {
    // #11: annotate's CLI addresses the WORKSPACE (--dir beside the graph), not the graph file.
    if (tool.dirFromGraph) flags.push('--dir', dirname(resolve(graphPath)));
    else pos.push(resolve(graphPath));
  }
  if (tool.pos) pos.push(...tool.pos(args));
  if (evidence) {
    if (tool.name !== 'codeweb_context') flags.push(...tool.argv(args));
    flags.push(...evidence);
  } else {
    flags.push(...tool.argv(args));
    // budget injection: default top-N unless the caller set the budget arg explicitly or asked full
    if (tool.budget) {
      const explicit = args[tool.budget.arg];
      if (explicit != null) flags.push(tool.budget.flag, String(explicit));
      else if (!args.full) flags.push(tool.budget.flag, String(tool.budget.value));
      if (args.offset != null && (tool.opt || []).includes('offset')) flags.push('--offset', String(args.offset));
    }
  }
  return [...flags, '--json', '--', ...pos];
}

// ---- tools/call ------------------------------------------------------------------------------
// API F4: bounded edit distance for the unknown-argument near-miss — lib/cli.mjs's exported
// implementation (codeweb's own gate flagged the drifted local copy this replaced).
const nearestArg = (key, valid) => {
  let best = null, bestD = 3; // suggest only within 2 edits — beyond that it is a different word
  for (const v of valid) { const d = editDistance(key.toLowerCase(), v.toLowerCase()); if (d < bestD) { bestD = d; best = v; } }
  return best;
};

// MCP-02/MCP-18: THE argument check, pure (no I/O), run before anything touches a value. Returns
// the first problem as a message naming the argument, or null. Order picks the most useful
// message: unknown keys (with the nearest valid one), then each argument against the published
// inputSchema, then the evidence-mode contract shared with the CLI, then the tool's cross-argument
// rules (tool-specs.mjs RULES — their single enforced source; the descriptions are the messages).
function validateToolArgs(tool, rawArgs) {
  if (rawArgs === null || typeof rawArgs !== 'object' || Array.isArray(rawArgs)) return 'arguments must be an object';
  const schema = inputSchemaOf(tool);
  const args = withoutNullOptionals(tool, rawArgs);
  // API F4: the CLI's one flag loop dies loudly on unknown flags; this transport ACCEPTED AND
  // IGNORED unknown argument names — a typo'd optional param (offest, winow, ful) silently
  // yielded default behavior instead of the correction the CLI would print.
  const known = Object.keys(schema.properties);
  for (const k of Object.keys(args)) {
    if (Object.hasOwn(schema.properties, k)) continue;
    const near = k.length <= 64 ? nearestArg(k, known) : null; // edit distance is O(len): skip junk keys
    const shown = k.length > 64 ? `${k.slice(0, 61)}...` : k;
    return `unknown argument: ${shown}${near ? ` — did you mean \`${near}\`?` : ''} (${tool.name} accepts: ${known.join(', ') || 'no arguments'})`;
  }
  // FORMS F2/F3, API F4: missing vs wrong type vs empty stay distinct verdicts, and numbers and
  // booleans are exact types (no "5" or "false" strings: a coerced "false" once meant TRUE).
  const problem = argumentProblem(schema, args);
  if (problem) return problem;
  if (['codeweb_context', 'codeweb_review'].includes(tool.name) && hasEvidenceArguments(args)) {
    const evidenceProblem = validateEvidenceArgs(tool.name, args);
    if (evidenceProblem) return evidenceProblem;
  }
  return crossArgumentProblem(tool.argRules || {}, args);
}

// Some MCP bridges send null for an omitted optional parameter. null on an OPTIONAL argument means
// absent (dropped, so no `!= null` check downstream ever sees it); on a required one it stays
// "missing required argument".
function withoutNullOptionals(tool, args) {
  const out = {};
  for (const [k, v] of Object.entries(args)) if (!(v === null && !tool.need.includes(k))) out[k] = v;
  return out;
}

function handleToolCall(id, params) {
  const name = params && params.name;
  const tool = TOOLS.find((t) => t.name === name);
  if (!tool) return fail(id, -32602, `unknown tool: ${name}`);
  let args = params.arguments == null ? {} : params.arguments; // absent/null: a no-argument call
  if (typeof args !== 'object' || Array.isArray(args)) return fail(id, -32602, `arguments must be an object (got ${Array.isArray(args) ? 'array' : typeof args})`);
  const problem = validateToolArgs(tool, args);
  if (problem) return errResult(id, problem);
  args = withoutNullOptionals(tool, args);
  // T6.2 (lead ruling): with no roots, no CLAUDE_PROJECT_DIR and no usable cwd (Codex 0.172), the
  // first codeweb_map with an explicit absolute target adopts it as the session's project, so the
  // confinement below then treats it as a declared root. A target the operator already allows
  // (CODEWEB_ALLOW_PATHS) needs no adoption.
  if (tool.map && args.target != null && !currentProject().dir
    && (typeof args.target !== 'string' || !isAbsolute(args.target) || confineToRoots(args.target, serverAllowedRoots()).problem)) {
    if (rootsUnanswered()) return errResult(id, ROOTS_PENDING);
    const adopt = adoptionProblem(args.target);
    if (adopt.problem) return errResult(id, adopt.problem);
    adoptedRoot = adopt.root;
  }
  // MCP-09/SEC-11: every path argument resolves inside an allowed root before anything reads,
  // writes or spawns with it; the normalized absolute path replaces the caller's string.
  const confined = confinePathArgs(tool, args);
  if (confined.problem) return errResult(id, confined.problem);
  args = confined.args;
  const evidenceMode = ['codeweb_context', 'codeweb_review'].includes(name) && hasEvidenceArguments(args);
  if (tool.map) return handleMap(id, args, params && params._meta);
  if (tool.name === 'codeweb_diff') return handleDiff(id, args, tool); // #33: in-process from cachedGraph, spawn fallback

  let graphPath = null;
  if (!tool.graphless) {
    const project = currentProject().dir;
    graphPath = args.graph || discoverGraph(project);
    if (!graphPath) {
      if (!project && !process.env.CODEWEB_WS) return errResult(id, rootsUnanswered() ? ROOTS_PENDING : unknownProjectProblem());
      // R11a: no graph AND a remembered unsupported-language failure -> route, don't re-wall.
      const marker = discoverUnsupported(project);
      if (marker) return errResult(id, `this repo was previously found to have no natively-supported source (marker: ${marker}) — codeweb's extractor cannot map it. In Claude Code, the /codeweb command's AGENT FALLBACK maps it by reading. Delete the marker file to retry codeweb_map.`);
      return errResult(id, NO_GRAPH);
    }
    // MCP-01: the graph is a PATH, never argv text. Resolve it and require an existing regular
    // file before any fast path, receipt bump or child sees it: {graph:"--write"} is the file
    // <cwd>/--write, which does not exist, so the call ends here with nothing written.
    graphPath = resolve(graphPath);
    let isFile = false;
    try { isFile = statSync(graphPath).isFile(); } catch { /* absent */ }
    if (!isFile) return errResult(id, graphNotFound(graphPath));
    const foreign = foreignProblemOf(graphPath);
    if (foreign) return errResult(id, foreign);
    // MCP-06/SEC-01: a graph whose meta.root escapes its workspace is refused by name, before any
    // body read, staleness sweep, auto-refresh or receipt write.
    if (!ROOT_EXEMPT_TOOLS.has(tool.name)) {
      const rootProblem = rootProblemOf(graphPath);
      if (rootProblem) return errResult(id, rootProblem);
    }
  }

  // Evidence modes deliberately precede ordinary cache guards, default budgets and auto-refresh.
  // Queue record writers explicitly without changing the ordinary context/review scheduling.
  if (evidenceMode) {
    const argv = childArgv(tool, args, graphPath, { evidence: evidenceCliArgs(args) });
    return enqueueChild(id, {
      kind: tool.name === 'codeweb_context' && args.evidenceReceipt ? 'reader' : 'writer',
      key: queueKeyFor(tool,args,graphPath), tool:tool.name, bin:tool.bin, argv,
      stdio:['ignore','pipe','pipe'], timeoutMs:SPAWN_TIMEOUT_MS,
      onSettle: tool.name === 'codeweb_review' ? spawnedToolReply(id,tool) : ({code,out,errBuf,timedOut}) => {
        if(timedOut || code == null) return errResult(id,timedOut ? 'evidence operation timed out' : 'evidence operation unavailable');
        const text=(out || '').trim();
        if(!text) return errResult(id,(errBuf || 'evidence operation unavailable').slice(0,1024));
        reply(id,{content:[{type:'text',text}],...(code===2?{isError:true}:{})});
      },
    });
  }
  if (graphPath) bump(resolve(graphPath), 'queriesServed'); // the receipt's denominator
  if (graphPath && AUTOREFRESH_TOOLS.has(tool.name)) autoRefresh(resolve(graphPath));

  // ACTIVATION A7: a map built with --allow-empty EXISTS but knows nothing. A normal-looking
  // answer from it ("0 callers", "0 matches") reads as a verdict about the code — it isn't.
  // Structural tools get one honest line instead. brief/stats/refresh/map still run: the brief
  // renders the empty verdict itself, and refresh/map are how the void gets filled.
  if (graphPath && STRUCTURAL_TOOLS.has(tool.name)) {
    try {
      const checkedGraph = cachedGraph(resolve(graphPath)).graph;
      if (checkedGraph.nodes.length === 0) {
        return errResult(id, `the map at ${graphPath} is EMPTY (built with --allow-empty; no supported source found) — structural answers would be vacuous, not "0 findings". Re-map at the code root, or use the /codeweb agent fallback for non-native languages.`);
      }
    } catch { /* unreadable graph: each tool's own path reports it */ }
  }

  // Fast path: the briefing assembles in-process from the cached graph (same object as the CLI
  // via brief-core). Any surprise falls back to the spawned artifact.
  if (tool.name === 'codeweb_brief') {
    try {
      const entry = cachedGraph(resolve(graphPath));
      const { graph, index } = entry;
      const payload = attachActivity(buildBrief(graph, index), resolve(graphPath));
      const stale = staleOnce(resolve(graphPath), entry);
      if (stale) payload.stale = stale;
      // RETENTION R1/R8: the progression tail rides the brief here too (hook/CLI parity).
      try { const h = readHistory(resolve(graphPath), 4); if (h.length >= 2) payload.history = h; } catch { /* best-effort */ }
      // AI-IDEAS 3: agent-written narration (provenance-labeled downstream); stale -> absent.
      try { const n = loadNarration(resolve(graphPath)); if (n) payload.narration = n; } catch { /* best-effort */ }
      return reply(id, { content: [{ type: 'text', text: JSON.stringify(payload) }] });
    } catch { /* fall through to the spawned artifact */ }
  }
  // Fast path: concept search answers in-process from the cached graph (same ranking as the CLI
  // via find-core; budget applied identically). Any surprise falls back to the spawned artifact.
  if (tool.name === 'codeweb_find') {
    try {
      const entry = cachedGraph(resolve(graphPath));
      const { graph, index } = entry;
      const { qtoks, results } = findSymbols(graph, index, String(args.query || ''));
      if (qtoks.length) {
        const limit = args.limit != null ? Number(args.limit) : (args.full ? Infinity : tool.budget.value);
        const offset = args.offset != null ? Math.max(0, Number(args.offset)) : 0;
        const items = results.slice(offset, Number.isFinite(limit) ? offset + limit : undefined);
        const domains = [...new Set(results.map((r) => r.domain))];
        const payload = {
          query: args.query, terms: qtoks,
          summary: `"${args.query}": ${results.length} match(es) across ${domains.length} domain(s)${results.length ? ` — top: ${results[0].id}` : ''}`,
          results: items, count: results.length, domains: domains.slice(0, 8),
        };
        const remaining = results.length - offset - items.length;
        if (remaining > 0) payload.more = { remaining, nextOffset: offset + items.length };
        const stale = staleOnce(resolve(graphPath), entry);
        if (stale) { payload.stale = stale; payload.summary += ` — graph is stale for ${stale.count}+ file(s); run codeweb_refresh`; }
        qualifyInformation(payload, graph);
        return reply(id, { content: [{ type: 'text', text: JSON.stringify(payload) }] });
      }
    } catch { /* fall through to the spawned artifact */ }
  }
  // Fast path (finding 20): explain — the tool the INSTRUCTIONS prescribe before every symbol
  // edit — assembles in-process from the cached graph via the same buildCards the CLI and the
  // pre-edit sidecar use (~256ms spawn+reparse -> cache-warm milliseconds). Payload identical to
  // explain.mjs --json, including the found:false + suggestions contract.
  if (tool.name === 'codeweb_explain') {
    try {
      const entry = cachedGraph(resolve(graphPath));
      const { graph, index } = entry;
      const ids = resolveSymbol(graph, args.symbol);
      if (!ids.length) {
        const suggestions = suggestSymbols(graph, args.symbol);
        const payload = { symbol: args.symbol, found: false, hint: `no symbol matches "${args.symbol}" — try codeweb_find "<free text>" (concept search, no name needed)${suggestions.length ? ' or a near-match below' : ''}` };
        if (suggestions.length) payload.suggestions = suggestions;
        qualifyInformation(payload, graph);
        return reply(id, { content: [{ type: 'text', text: JSON.stringify(payload) }] });
      }
      const cards = buildCards(graph, index, sourceReader(graph.meta && graph.meta.root), ids);
      const payload = { symbol: args.symbol, matched: ids, cards, summary: cards.map((c) => c.summary).join(' | ') };
      const stale = staleOnce(resolve(graphPath), entry);
      if (stale) { payload.stale = stale; payload.summary += ` — graph is stale for ${stale.count}+ file(s); run codeweb_refresh`; }
      qualifyInformation(payload, graph);
      return reply(id, { content: [{ type: 'text', text: JSON.stringify(payload) }] });
    } catch { /* fall through to the spawned artifact */ }
  }
  // Fast path (finding 20): context-pack — the other prescribed-per-edit tool — assembles
  // in-process via lib/context-core.mjs (the CLI's own assembler; byte-identical JSON). The
  // spawned path parsed the multi-MB graph fresh on every call.
  if (tool.name === 'codeweb_context') {
    try {
      const entry = cachedGraph(resolve(graphPath));
      const { graph, index } = entry;
      const ids = resolveSymbol(graph, args.symbol);
      if (!ids.length) {
        const suggestions = suggestSymbols(graph, args.symbol);
        const payload = { symbol: args.symbol, found: false, hint: `no symbol matches "${args.symbol}" — try codeweb_find "<free text>" (concept search, no name needed)${suggestions.length ? ' or a near-match below' : ''}` };
        if (suggestions.length) payload.suggestions = suggestions;
        qualifyInformation(payload, graph);
        return reply(id, { content: [{ type: 'text', text: JSON.stringify(payload) }] });
      }
      const limit = args.limit != null ? Number(args.limit) : (args.full ? null : tool.budget.value);
      const windowN = args.window != null ? Math.max(0, parseInt(String(args.window), 10) || 3) : 3;
      // API F5: whole-body rendering rides `bodies:"full"` — `full` only widens the lists.
      const payload = buildContextPack(graph, index, sourceReader(graph.meta?.root || null), ids, { symbol: args.symbol, windowN, fullBodies: args.bodies === 'full', limit, staleInfo: staleOnce(resolve(graphPath), entry) });
      return reply(id, { content: [{ type: 'text', text: JSON.stringify(payload) }] });
    } catch { /* fall through to the spawned artifact */ }
  }
  // Fast path: structural queries answer in-process from the cached graph (same payloads as the
  // CLI via query-core). Any surprise falls back to the spawned, tested artifact.
  const qkind = QUERY_KIND[tool.name];
  if (qkind) {
    try {
      const entry = cachedGraph(resolve(graphPath));
      const { graph, index } = entry;
      const limit = args.limit != null ? Number(args.limit) : (args.full ? null : tool.budget.value);
      const offset = args.offset != null ? Number(args.offset) : 0;
      const { payload, code } = runQuery(graph, index, { query: qkind, symbol: args.symbol, limit, offset });
      if (code === 0 || payload) {
        const stale = payload.found === false ? null : staleOnce(resolve(graphPath), entry);
        if (stale) {
          payload.stale = stale;
          if (payload.summary) payload.summary += ` — graph is stale for ${stale.count}+ file(s); run codeweb_refresh`;
        }
        return reply(id, { content: [{ type: 'text', text: JSON.stringify(payload) }] });
      }
    } catch { /* fall through to the spawned artifact */ }
  }
  // Fast path (#33): the value receipt is a ~200-byte stats.json the server already has the reader
  // for — spawning a child to read it cost 92–95 ms. cachedGraph(...) throws EXACTLY where the CLI's
  // loadGraph dies (missing/invalid graph), and that throw falls through to the spawned CLI whose
  // stderr/exit-2 becomes the errResult — so the fast path never invents its own error text.
  if (tool.name === 'codeweb_stats') {
    try {
      cachedGraph(resolve(graphPath));
      return reply(id, { content: [{ type: 'text', text: JSON.stringify(receiptPayload(resolve(graphPath))) }] });
    } catch { /* fall through to the spawned artifact (identical graph-not-found errResult) */ }
  }
  const bin = tool.bin || QUERY;
  // AC-11: compute the call-time staleness verdict for spawned graph-consuming tools so the reply
  // shaper can annotate it (memoized per burst — staleOnce). refresh is the fix itself, stats is
  // an activity receipt, annotate writes suppressions — none of them answers FROM the structure.
  let staleForReply = null;
  if (graphPath && !tool.graphless && !['codeweb_refresh', 'codeweb_stats', 'codeweb_annotate'].includes(tool.name)) {
    try { staleForReply = staleOnce(resolve(graphPath), cachedGraph(resolve(graphPath))) || null; } catch { /* annotation is best-effort */ }
  }
  // finding 19 + #30/#31/#32: spawned children are ASYNC and queue PER WORKSPACE (dir of graph.json /
  // map out / diff's `after`). spawnSync once blocked the readline loop, head-of-line-blocking every
  // queued request; fast-path tools answer in-process ABOVE and never queue. Readers on one workspace
  // now run concurrently under READER_CAP (I4) while still ordering after any earlier-queued writer
  // (I2); writers stay serialized (I1) and wait for earlier readers (I3). Replies may land out of
  // order — clients correlate by id; pendingAsync keeps stdin-close from killing in-flight work.
  enqueueChild(id, {
    kind: WRITER_TOOLS.has(tool.name) ? 'writer' : 'reader',
    key: queueKeyFor(tool, args, graphPath),
    tool: tool.name, bin, argv: childArgv(tool, args, graphPath),
    stdio: [tool.input ? 'pipe' : 'ignore', 'pipe', 'pipe'],
    input: tool.input ? (tool.input(args) || '') : undefined,
    timeoutMs: SPAWN_TIMEOUT_MS,
    onSettle: spawnedToolReply(id, tool, staleForReply),
  });
}

function handle(line) {
  const s = line.trim();
  if (!s) return;
  let msg;
  try { msg = JSON.parse(s); } catch { return fail(null, -32700, 'Parse error'); }
  // #34 (T-34.3): a JSON-RPC batch array — MINIMAL per-member fan-out. Each member is processed
  // exactly as if it had arrived on its own line; responses are emitted as individual NDJSON lines
  // in settle order, NOT collected into a response array (a documented deviation — a collector would
  // have to thread through a dozen async settle sites, and a cancel-suppressed member gets NO response
  // and would hold the array open forever). An EMPTY array is the JSON-RPC-mandated Invalid Request.
  if (Array.isArray(msg)) {
    if (msg.length === 0) return fail(null, -32600, 'Invalid Request');
    for (const m of msg) handleMessage(m);
    return;
  }
  handleMessage(msg);
}

// MCP-02: no request can end the server. A throw anywhere in synchronous handling answers
// JSON-RPC -32603 for that request (no stack in the reply) and the loop keeps serving; before,
// one uncaught TypeError took all 28 tools away for the rest of the session.
function handleMessage(msg) {
  try { return routeMessage(msg); }
  catch (e) {
    const id = validId(msg) ? msg.id : null;
    trace('internal-error', { id, message: String((e && e.message) || e) });
    if (id !== null && id !== undefined) fail(id, -32603, `internal error: ${String((e && e.message) || e).split('\n')[0]}`);
  }
}

// MCP-23: a JSON-RPC 2.0 id is a string, a number or null (absent = notification).
const validId = (msg) => msg !== null && typeof msg === 'object' && (msg.id === undefined || msg.id === null || typeof msg.id === 'string' || typeof msg.id === 'number');

// ---- MCP roots (T6.2/PLG-02) -------------------------------------------------------------------
const ROOTS_PENDING = "codeweb is waiting for the client's MCP roots (it asked with roots/list and has no answer yet), so it will not pick a project on its own. Retry this call in a moment. If this repeats, the client is not answering roots/list: set CLAUDE_PROJECT_DIR or CODEWEB_ALLOW_PATHS to the project, or restart the client.";
// A client that advertises the `roots` capability is asked for roots/list after initialization and
// again on each notifications/roots/list_changed. While an answer is outstanding, tools/call
// requests wait (a client may call a tool before it answers), up to ROOTS_WAIT_MS; then they run
// on whatever project is known. The answer to the LATEST request counts whenever it arrives, even
// after the wait, and until it does no target is adopted (rootsUnanswered): the client's declared
// boundary must not lose a race to the adoption fallback.
const ROOTS_WAIT_MAX_MS = 60_000; // setTimeout overflows past 2^31-1 ms and fires at once
const ROOTS_WAIT_MS = Number(process.env.CODEWEB_ROOTS_WAIT_MS) > 0 ? Math.min(Number(process.env.CODEWEB_ROOTS_WAIT_MS), ROOTS_WAIT_MAX_MS) : 3000; // tunable for tests
let clientListsRoots = false;
let rootsSeq = 0;
let latestRootsId = null; // id of the newest roots/list request; only its answer is used
let rootsAnswered = true; // false from a request until the answer to the newest one arrives
let holdTimer = null; // runs the held calls when the wait ends without an answer
const heldCalls = []; // tools/call messages waiting for roots
const rootsUnanswered = () => clientListsRoots && !rootsAnswered;
function requestRoots() {
  clearTimeout(holdTimer);
  latestRootsId = `codeweb-roots-${++rootsSeq}`;
  rootsAnswered = false;
  holdTimer = setTimeout(releaseHeld, ROOTS_WAIT_MS);
  send({ jsonrpc: '2.0', id: latestRootsId, method: 'roots/list' });
}
function releaseHeld() {
  clearTimeout(holdTimer);
  holdTimer = null;
  for (const m of heldCalls.splice(0)) { handleMessage(m); asyncDone(); }
}
// A JSON-RPC response from the client (no method). Never answered; only our roots/list is expected.
// An error answer counts as "no roots" (the fallbacks, including adoption, then apply).
function handleResponse(msg) {
  if (msg.id !== latestRootsId || rootsAnswered) return;
  rootsAnswered = true;
  if (!msg.error && msg.result && Array.isArray(msg.result.roots)) clientRoots = rootPaths(msg.result.roots);
  releaseHeld();
}

function routeMessage(msg) {
  // #34 (T-34.2): non-object frames (number/string/bool/null, and a nested array via fan-out) are
  // Invalid Request, not a silent drop.
  if (msg === null || typeof msg !== 'object' || Array.isArray(msg)) return fail(null, -32600, 'Invalid Request');
  // MCP-23: the request shape is checked before anything is served — jsonrpc "2.0", a string
  // method, a string/number/null id. A bad id is answered with id null (it cannot be echoed).
  if (!validId(msg)) return fail(null, -32600, 'Invalid Request: id must be a string, number or null');
  if (msg.jsonrpc !== '2.0') return fail(msg.id ?? null, -32600, 'Invalid Request: jsonrpc must be "2.0"');
  if (msg.method === undefined && msg.id != null && ('result' in msg || 'error' in msg)) return handleResponse(msg);
  if (typeof msg.method !== 'string') return fail(msg.id ?? null, -32600, 'Invalid Request: method must be a string');
  const { id, method, params } = msg;
  // #34 (T-34.1): cancellation is an id-less notification — handle it BEFORE the id-less drop. Kill
  // the in-flight child (or mark a still-queued job so it never spawns) and SUPPRESS its reply; the
  // job still releases its slot / writersPending / asyncDone (I5). Unknown or already-settled
  // requestId → ignore (MCP: a server MAY ignore it).
  if (method === 'notifications/cancelled') {
    const held = heldCalls.findIndex((m) => m.id === (params && params.requestId));
    if (held >= 0) { heldCalls.splice(held, 1); asyncDone(); return; }
    const j = inflight.get(params && params.requestId);
    if (j) { j.cancelled = true; j.kill(); }
    return;
  }
  if (method === 'notifications/initialized' || method === 'notifications/roots/list_changed') {
    if (clientListsRoots) requestRoots();
    return;
  }
  if (id === undefined || id === null) return; // other JSON-RPC notifications: never responded to
  if (method === 'initialize') {
    const wanted = params && params.protocolVersion;
    clientListsRoots = !!(params && params.capabilities && params.capabilities.roots);
    return reply(id, {
      protocolVersion: PROTOCOLS.has(wanted) ? wanted : DEFAULT_PROTOCOL,
      capabilities: { tools: {} },
      serverInfo: SERVER,
      instructions: INSTRUCTIONS,
    });
  }
  if (method === 'ping') return reply(id, {});
  if (method === 'tools/list') return reply(id, { tools: TOOLS.map((t) => ({ name: t.name, description: t.description, inputSchema: inputSchemaOf(t) })) });
  if (method === 'tools/call') {
    if (holdTimer) { heldCalls.push(msg); pendingAsync++; return; } // pendingAsync: stdin close waits for it
    return handleToolCall(id, params);
  }
  return fail(id, -32601, `method not found: ${method}`);
}

// Start the readline loop ONLY when run as the entry point (node mcp-server.mjs) — so tests can
// import the pure helpers (queueKeyFor) without a server attaching to their own stdin. The
// published bin is a Node-version-guard shim that dynamic-imports this file (argv[1] = the shim),
// so it announces itself via CODEWEB_BIN instead.
// PLG-01: sameFile follows symlinks, so a plugin under an aliased path (macOS /tmp, a symlinked
// ~/.claude) still starts.
const isMain = (!!process.argv[1] && sameFile(process.argv[1], fileURLToPath(import.meta.url)))
  || process.env.CODEWEB_BIN === '1';
// A person who types `codeweb-mcp --help` in a terminal gets an answer instead of a server waiting
// on stdin. Other arguments stay ignored: MCP clients launch the server with none.
const MCP_USAGE = 'usage: mcp-server.mjs [--help] [--version]\n'
  + `Runs the codeweb MCP server on stdin/stdout (${TOOLS.length} read-only tools). Your editor starts it; see: codeweb setup --help`;
const mainArg = isMain ? process.argv.slice(2).find((a) => ['--help', '-h', '--version', '-v'].includes(a)) : undefined;
if (mainArg === '--help' || mainArg === '-h') console.log(speakUsage(MCP_USAGE));
else if (mainArg) console.log(PKG_VERSION);
else if (isMain) {
  const rl = createInterface({ input: process.stdin });
  rl.on('line', handle);
  rl.on('close', () => { stdinClosed = true; if (pendingAsync <= 0) process.exit(0); });
}

// Exported for unit tests (the server side-effects are gated behind isMain above).
export { queueKeyFor, TOOLS, childArgv, inputSchemaOf, validateToolArgs, handleMessage, setClientRoots };
