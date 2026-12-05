// Golden regression for the false `log` super-hub — the crown-jewel test that proves the extractor
// fix stays fixed end-to-end.
//
// Default target: tests/fixtures/golden-ecc-scripts, a small synthetic tree shaped like the ecc
// plugin scripts where the bug was found (QA-09: the old default was a D:/ path on one machine, so
// all three tests skipped everywhere, CI included). It has the bug's ingredients: one genuine
// shared `log` hub (lib/utils.mjs), a bot file with its own `log` (discord/ecc-bot.mjs, the
// original false hub at indeg 127), five more files defining `log`, 24 bare `log()` calls with no
// definition or import in scope, and method calls (`logger.log()`, `console.log()`) that must
// never wire to a top-level `log`. CODEWEB_GOLDEN_TARGET still points the suite at the real ecc
// tree; that tree is living, so the suite pins DRIFT-ROBUST invariants, not snapshot numbers:
//   · the fix keeps the max `log` in-degree well under 60 (genuine), not a super-hub;
//   · discord/ecc-bot.mjs:log sits at a genuine single-digit in-degree (real in-file callers +
//     module-scope log() calls), not a hub;
//   · the CODEWEB_LEGACY_FALLBACK toggle fabricates the dropped edges back, so the fix is
//     load-bearing.
// The max in-degree < 60 assertion is a guard; the discord:log single-digit in-degree and the
// dropped > 20 count are what detect a regression (on the synthetic tree the legacy hub is 28).
// A missing target FAILS (no skip): a skipped floor is how this suite went unrun.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { runNode, tmpDir, cleanup, readJSON, script, ambiguousDropped, unresolvedDropped, indegree, TESTS_DIR } from './helpers.mjs';

const EXTERNAL = process.env.CODEWEB_GOLDEN_TARGET || null;
const TARGET = EXTERNAL || join(TESTS_DIR, 'fixtures', 'golden-ecc-scripts');
// "substantial" scales with the target: the real ecc tree is >1500 symbols, the synthetic one 59.
const MIN_NODES = EXTERNAL ? 1500 : 50;

const DISCORD_LOG = 'discord/ecc-bot.mjs:log'; // the original false super-hub (was indeg 127)
const GENUINE_MAX = 60; // fixed: the largest genuine `log` hub (utils.log) sits well under this

let WS, def, leg;
before(() => {
  assert.ok(existsSync(TARGET), `golden target not on disk: ${TARGET}`);
  WS = tmpDir('codeweb-golden-');
  const extract = (file, env) => {
    const out = join(WS, file);
    const r = runNode(script('extract-symbols.mjs'), [TARGET, '--no-ctags', '--out', out], { env });
    assert.equal(r.status, 0, `extractor failed:\n${r.stderr}`);
    // T3.1: a bare `log()` with no definition or import in scope is now dropped for lack of
    // evidence (unresolved) before it can be ambiguous; both counts are drops, never edges.
    return { frag: readJSON(out), dropped: ambiguousDropped(r.stderr) + unresolvedDropped(r.stderr) };
  };
  def = extract('default.json', {});
  leg = extract('legacy.json', { CODEWEB_LEGACY_FALLBACK: '1' });
});
after(() => { if (WS) cleanup(WS); });

const callEdges = (frag) => frag.edges.filter((e) => e.kind === 'call');
const maxLogIndeg = (frag) => {
  const call = callEdges(frag);
  return Math.max(...frag.nodes.filter((n) => n.label === 'log')
    .map((n) => call.filter((e) => e.to === n.id).length));
};

test('the extractor parses the full target into a substantial graph', () => {
  assert.ok(def.frag.nodes.length > MIN_NODES, `nodes ${def.frag.nodes.length} > ${MIN_NODES}`);
  assert.equal(def.frag.meta.symbols, def.frag.nodes.length, 'meta.symbols mirrors node count');
  assert.equal(def.frag.meta.engine, 'regex', '--no-ctags forces deterministic regex engine');
});

test('FIXED: no `log` super-hub — max log in-degree genuine (<60), discord:log single-digit', () => {
  // Guard the drift-robust assertion: if the living target ever loses ALL `log` symbols,
  // Math.max(...[]) is -Infinity and `-Infinity < 60` would silently pass. Fail loudly instead.
  assert.ok(def.frag.nodes.some((n) => n.label === 'log'), 'target still defines `log` symbols');
  assert.ok(maxLogIndeg(def.frag) < GENUINE_MAX,
    `max log in-degree ${maxLogIndeg(def.frag)} is genuine (< ${GENUINE_MAX}), not a fabricated hub`);
  const discordLogIndeg = indegree(callEdges(def.frag), DISCORD_LOG);
  assert.ok(discordLogIndeg >= 2 && discordLogIndeg < 10,
    `the original false hub now sits at a genuine single-digit in-degree (${discordLogIndeg}: real callers + module-scope calls), not the 127 super-hub`);
  assert.ok(def.dropped > 20, `genuine ambiguous or unresolved bare calls still dropped (${def.dropped}); method calls (obj.log()) are now excluded earlier by the leading-dot guard, not counted as drops`);
});

test('LEGACY toggle is load-bearing — fabricates the dropped edges back', () => {
  // The 127-log super-hub had TWO causes: ambiguous bare calls wired to byName[0] AND method calls
  // (obj.log()) matched to a top-level `log`. The leading-dot guard now fixes the method-call cause
  // permanently, so toggling only the bare-call fallback no longer rebuilds the full hub — but it is
  // still load-bearing: legacy drops nothing and fabricates the ambiguous edges back.
  assert.equal(leg.dropped, 0, 'legacy fabricates instead of dropping');
  assert.ok(leg.frag.edges.length > def.frag.edges.length,
    `legacy re-adds the fabricated edges (${leg.frag.edges.length} > ${def.frag.edges.length})`);
});
