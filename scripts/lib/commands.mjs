// CLI-06: the `codeweb <command>` table. One list feeds the package entry's dispatch, `codeweb
// help`, and the tests, so a tool documented for npm users is always reachable from the bin.
// `script` is relative to scripts/. Order is the order `codeweb help` prints.

export const SUBCOMMANDS = Object.freeze([
  { name: 'setup', script: 'setup.mjs', summary: 'print the MCP setup for one editor; changes no files' },
  { name: 'doctor', script: 'doctor.mjs', summary: 'check Node, the MCP server, and the map' },
  { name: 'review', script: 'review.mjs', summary: 'review changed lines: callers, findings, analysis limits' },
  { name: 'gate', script: 'ci-gate.mjs', summary: 'compare a base ref with the working tree; exit 1 on a regression' },
  { name: 'query', script: 'query.mjs', summary: 'callers, callees, impact, cycles, or orphans of a symbol' },
  { name: 'explain', script: 'explain.mjs', summary: 'one symbol: where it is, who calls it, what it calls' },
  { name: 'find', script: 'find.mjs', summary: 'search symbols by words when you do not know the name' },
  { name: 'context-pack', script: 'context-pack.mjs', summary: 'the smallest context needed to edit a symbol' },
  { name: 'diff', script: 'diff.mjs', summary: 'compare two maps; exit 1 on a regression' },
  { name: 'refresh', script: 'refresh.mjs', summary: 'update the map after edits; save a baseline' },
  { name: 'brief', script: 'brief.mjs', summary: 'a short summary of the map' },
  { name: 'stats', script: 'stats.mjs', summary: 'what codeweb has checked in this repo' },
  { name: 'optimize', script: 'optimize.mjs', summary: 'ranked findings you can act on' },
  { name: 'deadcode', script: 'deadcode.mjs', summary: 'code nothing calls, by confidence' },
  { name: 'hotspots', script: 'hotspots.mjs', summary: 'complex code that changes often' },
  { name: 'risk', script: 'risk.mjs', summary: 'symbols ranked by change risk' },
  { name: 'campaign', script: 'campaign.mjs', summary: 'a cleanup plan in safe steps' },
  { name: 'reading-order', script: 'reading-order.mjs', summary: 'what to read first in a domain, file, or symbol' },
  { name: 'break-cycles', script: 'break-cycles.mjs', summary: 'the edges to cut to break file cycles' },
  { name: 'simulate-edit', script: 'simulate-edit.mjs', summary: 'predict what a delete, merge, or move breaks' },
  { name: 'codemod', script: 'codemod.mjs', summary: 'plan (or --write) a merge of duplicate code' },
  { name: 'find-similar', script: 'find-similar.mjs', summary: 'existing code similar to a body or signature' },
  { name: 'placement', script: 'placement.mjs', summary: 'where a new function belongs' },
  { name: 'fitness', script: 'fitness.mjs', summary: 'check the map against architecture rules' },
  { name: 'annotate', script: 'annotate.mjs', summary: 'suppress or list false-positive findings' },
  { name: 'coverage', script: 'coverage.mjs', summary: 'add test coverage from an lcov or c8 report' },
  { name: 'trend', script: 'trend.mjs', summary: 'chart structural health across commits or maps' },
  { name: 'serve', script: 'serve.mjs', summary: 'serve the report on 127.0.0.1' },
  { name: 'mcp', script: 'mcp-server.mjs', summary: 'run the MCP stdio server (same as codeweb-mcp)' },
]);

export const commandNamed = (name) => SUBCOMMANDS.find((c) => c.name === name) || null;
