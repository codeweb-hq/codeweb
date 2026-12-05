#!/usr/bin/env node
// codeweb context-pack — blast-radius-scoped context for a symbol. Returns the target body, the
// direct callers (the call sites that break if the contract changes — as CALL-SITE WINDOWS, a few
// lines around each use, not whole function bodies), the direct callees (dependencies —
// location-only to stay bounded), and the transitive impact set (ids only). Lets an agent edit with
// a minimal window instead of grepping and reading whole files. Read-only, deterministic.
//
// The window default is the token budget made real: whole caller bodies blew a single "bounded"
// pack past 300KB on a busy symbol (88 callers x full functions); the agent needs the call sites.
// --full-bodies restores the old shape when a consumer genuinely wants every caller in full.
//
// Usage: node context-pack.mjs <graph.json> <symbol> [--window N] [--full-bodies] [--limit N] [--json]
// Exit: 0 ok, 1 symbol not found, 2 usage/IO.

import { buildIndex, resolveSymbol, suggestSymbols } from './lib/graph-ops.mjs';
import { buildContextPack } from './lib/context-core.mjs'; // finding 20: one payload assembler, two transports (CLI + MCP fast path)
import { qualifyInformation } from './lib/analysis-completeness.mjs';

const USAGE = 'usage: context-pack.mjs [graph.json] <symbol> [--window N] [--full-bodies] [--limit N] [--capture-evidence --task ID | --receipt ID --task ID --section NAME [--result ID] [--offset N]] [--json]   (or set CODEWEB_WS)';
import { die, emitJson, finish, loadGraph, sourceReader, parseArgs, splitGraphArg } from './lib/cli.mjs';
import { hasEvidenceArguments, validateEvidenceArgs, evidenceArgsFromCli } from './lib/evidence-args.mjs';
import { bump } from './lib/stats.mjs'; // #10: CLI queries count toward the receipt too

// finding 24: THE flag loop (lib/cli.mjs parseArgs) — one unknown-flag policy, --help included.
const { opts, pos } = parseArgs(process.argv.slice(2), {
  usage: USAGE,
  flags: {
    'capture-evidence': { type: 'bool' },
    task: { type: 'string' }, receipt: { type: 'string' }, result: { type: 'string' }, section: { type: 'string' }, offset: { type: 'string' },
    json: { type: 'bool', default: false },
    window: { type: 'number', default: 3 },
    'full-bodies': { type: 'bool', default: false },
    limit: { type: 'number', default: null },
  },
});
const { json, limit } = opts, windowN = Math.max(0, opts.window), fullBodies = opts['full-bodies'];
// CLI-20: the shared grammar — `[graph.json] <symbol>`; without a graph, loadGraph discovers it
// (#5: env or nearest .codeweb); extras exit 2.
const { graph: graphPath, rest: [symbol] } = splitGraphArg(pos, { operands: 1, usage: USAGE });
if (!symbol) die(USAGE, 2);

const evidenceArgs = evidenceArgsFromCli(opts);
if (hasEvidenceArguments(evidenceArgs)) {
  const argv = process.argv.slice(2), flagArgv = argv.includes('--') ? argv.slice(0, argv.indexOf('--')) : argv; // MCP-01: tokens after -- are positionals
  for (const [flag,key] of [['limit','limit'],['window','window'],['full-bodies','bodies']]) {
    if (flagArgv.some(a => a === '--'+flag || a.startsWith('--'+flag+'='))) evidenceArgs[key]=opts[flag];
  }
  const problem = validateEvidenceArgs('codeweb_context',{...evidenceArgs,symbol});
  if(problem) die(problem,2);
}
const { graph, abs } = loadGraph(graphPath, { usage: USAGE });
if (hasEvidenceArguments(evidenceArgs)) {
  const { evidenceContext, renderEvidence } = await import('./lib/evidence-service.mjs');
  const result = await evidenceContext(abs, graph, { ...evidenceArgs, symbol });
  if(json) emitJson(result.payload,result.code);
  else { console.log(renderEvidence(result.payload)); finish(result.code); }
} else {

const ids = resolveSymbol(graph, symbol);
if (!ids.length) {
  const suggestions = suggestSymbols(graph, symbol); // #2: offer the nearest labels, not a dead end
  if (json) {
    // finding 20: --json now emits the same found:false contract explain.mjs adopted in #2 — the
    // old stderr die() left MCP parity replying an EMPTY string on a miss.
    const payload = { symbol, found: false, hint: `no symbol matches "${symbol}" — try codeweb_find "<free text>" (concept search, no name needed)${suggestions.length ? ' or a near-match below' : ''}` };
    if (suggestions.length) payload.suggestions = suggestions;
    emitJson(qualifyInformation(payload, graph), 1);
  } else {
    die(`symbol not found: ${symbol}${suggestions.length ? ` — near matches: ${suggestions.join(', ')}` : ''} (concept search: codeweb find "<free text>")`, 1);
  }
} else {

bump(abs, 'queriesServed');
const index = buildIndex(graph);
// finding 20: the whole payload assembles in lib/context-core.mjs — the same code the MCP fast
// path serves, so the two transports cannot drift (byte-identical JSON, field order included).
const payload = buildContextPack(graph, index, sourceReader(graph.meta?.root || null), ids, { symbol, windowN, fullBodies, limit });
const sourceAvailable = payload.sourceAvailable;

if (json) { emitJson(payload); } else {

console.log(`context-pack: ${symbol} -> ${ids.join(', ')}`);
console.log(`source: ${sourceAvailable ? `available — ${payload.mode}` : 'absent — bodies null'}`);
for (const t of payload.target) {
  console.log(`\n# target ${t.id}  (${t.file}:${t.line}, ${t.loc} loc, ${t.domain})`);
  if (t.body) console.log(t.body);
}
console.log(`\ncallers (${payload.callers.length}) — call sites that may need updating:`);
for (const c of payload.callers) console.log(`  ${c.id}  (${c.file}:${c.line})`);
console.log(`callees (${payload.callees.length}) — dependencies:`);
for (const c of payload.callees) console.log(`  ${c.id}`);
console.log(`blast radius: ${payload.blastRadius.count} transitive caller(s)`);
finish();
}
}

} // ordinary context mode
