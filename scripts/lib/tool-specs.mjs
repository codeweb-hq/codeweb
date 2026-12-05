// D1 (DEBT.md, see reports/archive/README.md): THE tool-interface manifest — every MCP tool's INTERFACE declared once.
// Each tool used to state its interface once per surface (the script's parseArgs spec,
// mcp-server's TOOLS table, the docs) and 5 of mcp-server's 7 recorded fix commits were exactly
// that triplication drifting (CLI↔MCP parity). One spec per tool now: mcp-server.mjs composes
// its TOOLS table from these objects (schema, validation, budget injection, script binding,
// description budget-numbers); query.mjs derives its mode flags from the `kind` entries; budget-
// carrying CLIs read their default via budgetOf(); and the release gate counts/audits tool names
// here (release-utils.mjs: no name may be re-declared in mcp-server.mjs, no prose surface may
// name a tool that isn't in this union). Entries stay in served (tools/list) order.
//
// Shape — interface DATA only (behavior stays with its transport):
//   name          the MCP tool name (the gate's unit of identity)
//   kind          query.mjs mode flag (--<kind>) — the six shared-shape query tools
//   bin           the serving script under scripts/ (omitted: kind tools default to query.mjs;
//                 codeweb_map is served by the in-server handleMap)
//   need          required MCP args (validated; for kind tools, 'symbol' also means the CLI
//                 mode flag takes a value)
//   opt           optional args (the MCP schema's property list)
//   budget        { arg, flag, value } injected when the caller passes neither `arg` nor
//                 full:true — flag/value speak the CLI's dialect
//   graphless     tool takes no graph argument (diff, map)
//   dirFromGraph  CLI addresses the WORKSPACE (--dir beside the graph), not the graph file
//   map           served by handleMap in-process (no child bin)
//   argRules      cross-argument constraints, as JSON Schema keywords the server enforces
//                 (MCP-18) — see RULES below; argRulesText says them in the tool description
// Zero imports by design: pure data every consumer (and the gate's text scan) can afford.

// ---- cross-argument rules (MCP-18) ------------------------------------------------------------
// These rules are NOT published in inputSchema. The Anthropic Messages API answers 400 "input_schema
// does not support oneOf, allOf, or anyOf at the top level" (anthropics/claude-code#5973), current
// Claude Code silently drops such a tool, and no client documents dependentRequired/
// dependentSchemas/not/if at the root either. So the published root stays plain (type, properties,
// required, additionalProperties) and each rule is (a) enforced by the server from this data and
// (b) said in the tool description (`text`).
// They are still written as JSON Schema so a test can check the server against a real validator:
// "at least one of A, B" is `not` over "A and B both absent"; "at most one" rides dependentSchemas.
// Each subschema's description is the error message the caller sees: these rules are the ONLY
// enforcement of the cross-argument constraints for the tools that have them (no worded copies).
const ABSENT = { not: {} }; // a property schema no value satisfies: "this argument is absent"
const anyPresent = (keys) => ({ anyOf: keys.map((k) => ({ required: [k] })) });
const atLeastOne = (description, props) => ({ not: { description, properties: props } });
const rule = (text, schema) => ({ text, schema });
const RECEIPT_SECTIONS = ['callers', 'callees', 'impact', 'questions'];
const RESULT_SECTIONS = ['added', 'removed', 'witnessChanged', 'questions'];
export const EVIDENCE_SECTIONS = [...new Set([...RECEIPT_SECTIONS, ...RESULT_SECTIONS])];
const SIMULATE_MODES = 'pass exactly one of `delete` (symbol), `merge` (id1,id2,…), or `move` (symbol, with `to`: target file)';
const RULES = {
  // Mirrors lib/evidence-args.mjs validateEvidenceArgs for the context modes.
  codeweb_context: rule('Evidence mode: captureEvidence:true with task captures a receipt; evidenceReceipt with task and evidenceSection (plus evidenceResult for a result page) reads a historical page; evidence mode takes none of full, bodies, window, limit.', {
    dependentRequired: {
      captureEvidence: ['task'], evidenceReceipt: ['task', 'evidenceSection'], evidenceResult: ['task', 'evidenceReceipt'],
      evidenceSection: ['task', 'evidenceReceipt'], evidenceOffset: ['task', 'evidenceReceipt'],
    },
    dependentSchemas: {
      task: {
        description: 'evidence needs captureEvidence:true or evidenceReceipt, and takes none of full, bodies, window, limit',
        anyOf: [{ required: ['captureEvidence'] }, { required: ['evidenceReceipt'] }],
        not: anyPresent(['full', 'bodies', 'window', 'limit']),
      },
      captureEvidence: {
        description: 'capture and historical page modes are mutually exclusive',
        not: anyPresent(['evidenceReceipt', 'evidenceResult', 'evidenceSection', 'evidenceOffset']),
      },
      evidenceSection: {
        description: `with evidenceResult, evidenceSection is one of ${RESULT_SECTIONS.join(', ')}; otherwise one of ${RECEIPT_SECTIONS.join(', ')}`,
        anyOf: [
          { required: ['evidenceResult'], properties: { evidenceSection: { enum: RESULT_SECTIONS } } },
          { properties: { evidenceResult: ABSENT, evidenceSection: { enum: RECEIPT_SECTIONS } } },
        ],
      },
    },
  }),
  codeweb_review: rule('Evidence mode: evidenceReceipt and task go together.', { dependentRequired: { task: ['evidenceReceipt'], evidenceReceipt: ['task'] } }),
  codeweb_refresh: rule('Pass baseline:true or snapshot:true, not both.', {
    dependentSchemas: { snapshot: {
      description: 'choose baseline:true BEFORE editing or snapshot:true AFTER editing, not both',
      not: { required: ['baseline'], properties: { snapshot: { const: true }, baseline: { const: true } } },
    } },
  }),
  codeweb_find_similar: rule('Requires `signature` or `body`.', atLeastOne('pass `signature` (a candidate signature) or `body` (a code snippet)', { signature: ABSENT, body: ABSENT })),
  // API F4: scope without value used to answer the whole-repo question instead of the scoped one.
  codeweb_reading_order: rule('`scope` and `value` go together.', { dependentSchemas: {
    scope: { description: 'scope needs `value` (the domain name, file path, or symbol) — without it the answer would cover the whole repo', required: ['value'] },
    value: { description: '`value` needs `scope` (domain | file | symbol) to say what kind of value it is', required: ['scope'] },
  } }),
  codeweb_simulate: rule('Requires exactly one of `delete`, `merge` or `move`; `move` needs `to`.', {
    ...atLeastOne(SIMULATE_MODES, { delete: ABSENT, merge: ABSENT, move: ABSENT }),
    dependentRequired: { move: ['to'] },
    dependentSchemas: {
      delete: { description: SIMULATE_MODES, not: anyPresent(['merge', 'move']) },
      merge: { description: SIMULATE_MODES, not: anyPresent(['delete', 'move']) },
      move: { description: SIMULATE_MODES, not: anyPresent(['delete', 'merge']) },
    },
  }),
  codeweb_annotate: rule('Requires `suppress` or list:true.', atLeastOne('pass `suppress` (a finding fingerprint, from codeweb_deadcode/overlap output) or list:true', { suppress: ABSENT, list: { not: { const: true } } })),
};

export const TOOL_SPECS = [
  { name: 'codeweb_callers', kind: 'callers', need: ['symbol'], opt: ['graph', 'limit', 'offset', 'full'], budget: { arg: 'limit', flag: '--limit', value: 20 } },
  { name: 'codeweb_dependents', kind: 'dependents', need: ['symbol'], opt: ['graph', 'limit', 'offset', 'full'], budget: { arg: 'limit', flag: '--limit', value: 20 } },
  { name: 'codeweb_callees', kind: 'callees', need: ['symbol'], opt: ['graph', 'limit', 'offset', 'full'], budget: { arg: 'limit', flag: '--limit', value: 20 } },
  { name: 'codeweb_impact', kind: 'impact', need: ['symbol'], opt: ['graph', 'limit', 'offset', 'full'], budget: { arg: 'limit', flag: '--limit', value: 20 } },
  { name: 'codeweb_cycles', kind: 'cycles', need: [], opt: ['graph', 'limit', 'offset', 'full'], budget: { arg: 'limit', flag: '--limit', value: 15 } },
  { name: 'codeweb_orphans', kind: 'orphans', need: [], opt: ['graph', 'limit', 'offset', 'full'], budget: { arg: 'limit', flag: '--limit', value: 25 } },
  { name: 'codeweb_tests', kind: 'tests', need: ['symbol'], opt: ['graph', 'limit', 'offset', 'full'], budget: { arg: 'limit', flag: '--limit', value: 20 } },
  { name: 'codeweb_diff', bin: 'diff.mjs', need: [], opt: ['before', 'after', 'refresh'], graphless: true },
  { name: 'codeweb_explain', bin: 'explain.mjs', need: ['symbol'], opt: ['graph'] },
  { name: 'codeweb_brief', bin: 'brief.mjs', need: [], opt: ['graph'] },
  { name: 'codeweb_find', bin: 'find.mjs', need: ['query'], opt: ['graph', 'limit', 'offset', 'full'], budget: { arg: 'limit', flag: '--limit', value: 10 } },
  { name: 'codeweb_context', bin: 'context-pack.mjs', need: ['symbol'], opt: ['graph', 'limit', 'window', 'full', 'bodies', 'captureEvidence', 'task', 'evidenceReceipt', 'evidenceResult', 'evidenceSection', 'evidenceOffset'], budget: { arg: 'limit', flag: '--limit', value: 12 } },
  { name: 'codeweb_refresh', bin: 'refresh.mjs', need: [], opt: ['graph', 'snapshot', 'baseline'] },
  { name: 'codeweb_find_similar', bin: 'find-similar.mjs', need: [], opt: ['graph', 'signature', 'body', 'structural'] },
  { name: 'codeweb_placement', bin: 'placement.mjs', need: ['calls'], opt: ['graph'] },
  { name: 'codeweb_review', bin: 'review.mjs', need: ['changed'], opt: ['graph', 'before', 'gate', 'evidenceReceipt', 'task'] },
  { name: 'codeweb_fitness', bin: 'fitness.mjs', need: [], opt: ['graph', 'rules'] },
  { name: 'codeweb_risk', bin: 'risk.mjs', need: [], opt: ['graph', 'changed', 'limit', 'offset', 'full', 'all'], budget: { arg: 'limit', flag: '--limit', value: 15 } },
  { name: 'codeweb_break_cycles', bin: 'break-cycles.mjs', need: [], opt: ['graph', 'limit', 'offset', 'full'], budget: { arg: 'limit', flag: '--limit', value: 10 } },
  { name: 'codeweb_deadcode', bin: 'deadcode.mjs', need: [], opt: ['graph', 'limit', 'full', 'all'], budget: { arg: 'limit', flag: '--limit', value: 20 } },
  { name: 'codeweb_codemod', bin: 'codemod.mjs', need: ['merge'], opt: ['graph', 'into'] },
  { name: 'codeweb_hotspots', bin: 'hotspots.mjs', need: [], opt: ['graph', 'limit', 'offset', 'full', 'all'], budget: { arg: 'limit', flag: '--limit', value: 15 } },
  { name: 'codeweb_campaign', bin: 'campaign.mjs', need: [], opt: ['graph', 'budget', 'full', 'all'], budget: { arg: 'budget', flag: '--budget', value: 25 } },
  { name: 'codeweb_reading_order', bin: 'reading-order.mjs', need: [], opt: ['graph', 'scope', 'value', 'budget'], budget: { arg: 'budget', flag: '--budget', value: 20 } },
  { name: 'codeweb_simulate', bin: 'simulate-edit.mjs', need: [], opt: ['graph', 'delete', 'merge', 'into', 'move', 'to'] },
  { name: 'codeweb_annotate', bin: 'annotate.mjs', need: [], opt: ['graph', 'suppress', 'note', 'list'], dirFromGraph: true },
  { name: 'codeweb_stats', bin: 'stats.mjs', need: [], opt: ['graph'] },
  { name: 'codeweb_map', need: [], opt: ['target', 'out'], graphless: true, map: true },
];

for (const spec of TOOL_SPECS) if (RULES[spec.name]) { spec.argRules = RULES[spec.name].schema; spec.argRulesText = RULES[spec.name].text; }

/** The six shared-shape query tools (query.mjs derives its mode flags from these). */
export const QUERY_TOOL_SPECS = TOOL_SPECS.filter((s) => s.kind);

/** A budget-carrying CLI's default top-N — so the script and the injected MCP budget can never
 *  be two literals again (D1's original drift example: find.mjs 10 vs the TOOLS table 10). */
export const budgetOf = (name) => TOOL_SPECS.find((s) => s.name === name)?.budget?.value;
