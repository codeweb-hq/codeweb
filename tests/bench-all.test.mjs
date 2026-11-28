// Spec C (docs/specs/bench-all-ci-gates.md): bench:all is the standing measurement behind every
// published number, and --gate turns its budgets into CI promises. BDD:
//   B1 given a mapped fixture, when bench:all runs, then benchmarks.json carries every section
//      and all session responses are valid JSON. (The site mirror was removed 2026-07-27,
//      operator-ruled: write-only, no reader ever shipped.)
//   B2 given a budget lowered below reality, when --gate runs, then exit 1 names the violation
//      (and the real budgets pass).
//   B3 given a ledger claim citing a missing source, then the claims audit fails naming it.
//   B4 given no corpus, then the tsEngine section says skipped — with the reason, never silently.
//   B5 given --check, then the budgets are still enforced but benchmarks.json is not rewritten
//      (a verification re-run must not dirty the tracked receipt with fresh wall-clock timings).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { runNode, tmpDir, cleanup, writeTree, readJSON, PLUGIN_ROOT } from './helpers.mjs';
import { auditClaims, sourceExists } from '../scripts/lib/claims-check.mjs';

const ALL = join(PLUGIN_ROOT, 'bench', 'all.mjs');

const FIXTURE = {
  'src/a.js': 'export function alpha(x) {\n  return beta(x) + 1;\n}\n',
  'src/b.js': "import { alpha } from './a.js';\nexport function beta(x) {\n  return x * 2;\n}\nexport function gamma() {\n  return alpha(3) + beta(1);\n}\n",
};

function runAll(dir, extra = []) {
  const out = join(dir, 'benchmarks.json');
  const r = runNode(ALL, ['--target', join(dir, 'src'), '--ws', join(dir, 'ws'), '--corpus', join(dir, 'no-such-corpus'), '--out', out, ...extra]);
  return { r, out };
}

test('B1+B4: sections present, session valid, corpus skip explicit', () => {
  const dir = tmpDir('codeweb-benchall-');
  try {
    writeTree(dir, FIXTURE);
    const { r, out } = runAll(dir);
    assert.equal(r.status, 0, r.stderr);
    const b = readJSON(out);
    for (const k of ['pipeline', 'session', 'toolBudgets', 'advisors', 'loaded', 'cyclic', 'tsEngine', 'budgets', 'ranAt']) assert.ok(b[k], `section ${k} present`);
    assert.equal(b.session.allValidJson, true, 'every MCP response parsed and succeeded');
    assert.equal(b.session.calls.length, 12, 'the representative session is 12 calls');
    assert.equal(b.pipeline.stagesReused, true, 'the no-change rerun reused stages');
    assert.ok(b.pipeline.stageMs && b.pipeline.stageMs.extract >= 0, 'per-stage times parsed from run.mjs stderr (finding 13a)');
    for (const [name, a] of Object.entries(b.advisors)) assert.equal(a.ok, true, `advisor ${name} ran clean (finding 13c)`);
    assert.equal(b.loaded.ok, true, 'loaded corpus mapped');
    assert.ok(b.loaded.overlapFindings >= 15, `loaded corpus triggers the machinery (${b.loaded.overlapFindings} findings; 15 clusters planted) (finding 13b)`);
    assert.equal(b.loaded.lshEngaged, true, 'the LSH path engages on its own at loaded-corpus scale');
    assert.match(b.tsEngine.skipped || '', /corpus absent/, 'B4: skip carries its reason');
  } finally { cleanup(dir); }
});

test('B2: a lowered budget fails the gate by name; real budgets pass', () => {
  const dir = tmpDir('codeweb-benchall-');
  try {
    writeTree(dir, FIXTURE);
    const tight = join(dir, 'tight.json');
    writeFileSync(tight, JSON.stringify({ sessionTokensMax: 20000, perToolBytesMax: 10, warmRefreshFactorMax: 2.0, loadedOverlapFindingsMin: 99999 }));
    const bad = runAll(dir, ['--budgets', tight, '--gate']);
    assert.equal(bad.r.status, 1, 'gate fails');
    assert.match(bad.r.stderr, /perToolBytesMax/, 'violation named');
    assert.match(bad.r.stderr, /loadedOverlapFindingsMin/, 'loaded-corpus violation named too (finding 13b)');
    const good = runAll(dir, ['--gate']);
    assert.equal(good.r.status, 0, `real budgets hold (${good.r.stderr})`);
  } finally { cleanup(dir); }
});

// The measurability predicate is what stands between a toy fixture and the repo-scale stage
// budgets. It went wrong twice by measuring a WALL-CLOCK quantity: first a raw-ms floor on the
// baseline's wall time, then the same floor on wall time minus a spawn median. Either way one slow
// moment during the single baseline sample (a preempted process on a loaded machine) turned a
// 3-symbol fixture "measurable", the repo-scale factor budgets were applied to it, and a slow
// advisor sample then failed the gate (QA-07, CLI-32: `advisor breakCycles: 0.63x > 0.45x` on a
// clean checkout). The predicate is now a deterministic size (symbols), so no amount of load can
// flip it. This test makes the load deterministic: a preload stalls the regex baseline and
// break-cycles by 700 ms each, which is exactly the slow moment that used to flip the predicate.
function stallPreload(dir) {
  const file = join(dir, 'stall.mjs');
  writeFileSync(file, [
    "const a = process.argv.join(' ');",
    "if (a.includes('.regex-base.json') || a.includes('break-cycles.mjs')) {",
    "  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 700);",
    '}',
  ].join('\n') + '\n');
  return { NODE_OPTIONS: `${process.env.NODE_OPTIONS || ''} --import=${pathToFileURL(file).href}`.trim() };
}

test('B2b: a toy fixture is unmeasurable however slow the machine is (the stage budgets stay off)', () => {
  const dir = tmpDir('codeweb-benchall-');
  try {
    writeTree(dir, FIXTURE);
    const out = join(dir, 'benchmarks.json');
    const args = ['--target', join(dir, 'src'), '--ws', join(dir, 'ws'), '--corpus', join(dir, 'no-such-corpus'), '--out', out];
    const env = stallPreload(dir);
    const r = runNode(ALL, args, { env });
    assert.equal(r.status, 0, r.stderr);
    const b = readJSON(out);
    const p = b.pipeline;
    assert.ok(p.regexExtractBaselineMs >= 700, `the stall really hit the baseline sample (${p.regexExtractBaselineMs}ms)`);
    // Two files and three symbols: no machine, however slow, makes this a measurable target.
    assert.equal(p.warmFactorVsRegexBaseline, null, 'the warm factor is skipped on a toy fixture');
    for (const [stage, factor] of Object.entries(p.stageFactorsVsRegexBaseline)) {
      assert.equal(factor, null, `stage ${stage} must not carry a factor on an unmeasurable target`);
    }
    for (const [name, a] of Object.entries(b.advisors)) {
      assert.equal(a.factorVsRegexBaseline, null, `advisor ${name} must not carry a factor on an unmeasurable target`);
    }
    assert.equal(b.cyclic.breakCyclesFactorVsRegexBaseline, null, 'nor the cyclic break-cycles factor');
    assert.match(p.warmFactorNote, /symbols/, 'the skip states which quantity fell below the floor');
    // ...so the real budgets hold on a toy fixture under any load (the B2/B5 flake).
    const checked = runNode(ALL, [...args, '--check'], { env });
    assert.equal(checked.status, 0, `real budgets hold under a stalled sample (${checked.stderr})`);
  } finally { cleanup(dir); }
});

test('B5: --check enforces the budgets without rewriting the receipt', () => {
  const dir = tmpDir('codeweb-benchall-');
  try {
    writeTree(dir, FIXTURE);
    // A committed receipt stands in for bench/results/benchmarks.json; --check must leave it byte-identical.
    const out = join(dir, 'benchmarks.json');
    const sentinel = JSON.stringify({ ranAt: 'committed-receipt', pipeline: {} }, null, 2) + '\n';
    writeFileSync(out, sentinel);
    const run = (extra) => runNode(ALL, ['--target', join(dir, 'src'), '--ws', join(dir, 'ws'), '--corpus', join(dir, 'no-such-corpus'), '--out', out, ...extra]);

    const checked = run(['--check']);
    assert.equal(checked.r === undefined ? checked.status : checked.r.status, 0, checked.stderr);
    assert.equal(readFileSync(out, 'utf8'), sentinel, '--check must not overwrite the committed receipt');
    assert.match(checked.stdout, /did NOT write/, 'the no-write decision is stated, never silent');

    // ...and it is a real gate: a budget lowered below reality still fails, and still writes nothing.
    const tight = join(dir, 'tight.json');
    writeFileSync(tight, JSON.stringify({ sessionTokensMax: 20000, perToolBytesMax: 10, warmRefreshFactorMax: 2.0, loadedOverlapFindingsMin: 99999 }));
    const bad = runNode(ALL, ['--target', join(dir, 'src'), '--ws', join(dir, 'ws'), '--corpus', join(dir, 'no-such-corpus'), '--out', out, '--budgets', tight, '--check']);
    assert.equal(bad.status, 1, '--check gates like --gate');
    assert.match(bad.stderr, /perToolBytesMax/, 'violation named');
    assert.equal(readFileSync(out, 'utf8'), sentinel, 'a failing --check writes nothing either');

    // Contrast: plain --gate DOES publish, which is why verification uses --check.
    const wrote = run(['--gate']);
    assert.equal(wrote.status, 0, wrote.stderr);
    assert.notEqual(readFileSync(out, 'utf8'), sentinel, '--gate rewrites the receipt with fresh timings');
    assert.ok(existsSync(out));
  } finally { cleanup(dir); }
});

test('B3: claims audit fails on a missing source and passes on the real tree', () => {
  const missing = auditClaims(PLUGIN_ROOT, {
    product: { claims: [{ claim: 'ghost', source: 'no-such-file.json' }], proof: { headline: [] } },
    readme: '',
  });
  assert.equal(missing.ok, false);
  assert.equal(missing.missing[0].source, 'no-such-file.json');

  const product = JSON.parse(readFileSync(join(PLUGIN_ROOT, 'site', 'data', 'product.json'), 'utf8'));
  const readme = readFileSync(join(PLUGIN_ROOT, 'README.md'), 'utf8');
  const real = auditClaims(PLUGIN_ROOT, { product, readme });
  assert.deepEqual(real.missing, [], 'every shipped claim source exists');
  assert.equal(sourceExists(PLUGIN_ROOT, 'oracle-ab.json'), true, 'bare bench/results filenames resolve');
});
