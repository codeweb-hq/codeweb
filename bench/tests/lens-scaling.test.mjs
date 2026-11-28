// Bench-only (QA-07, OPS-21): wall-clock scaling checks for the VS Code lens pass. These measure
// milliseconds, so they run in the CI bench job (`npm run test:bench`), never in the default suite
// that gates every edit and commit. They lived in tests/vscode-lens.test.mjs until the linear check
// failed main CI on windows (run 41212609298: 2N pass 3.82x the N pass on a loaded runner). The
// deterministic shape guard (no shift()/spread-merge in blastOf) and the memo counting tests stay
// in the default suite.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import lensCore from '../../editor/vscode-codeweb/lens-core.js';

const { buildLensIndex, lensesForFile } = lensCore;

// finding #38 budget: the full-file lens pass must scale ~linearly — not the super-linear blow-up
// the shift() walk risked. Factor-based (CI noise on ubuntu 8 / windows 11 can't flap it), via
// SCALE DOUBLING: the pass at 2N over the pass at N. Linear ⇒ ≈2×; a quadratic regression ⇒ ≈4×.
// (Doubling is used instead of pass÷index-build because the build is a few ms — too small and
// GC/JIT-jittery to be a stable divisor; the doubling ratio cancels machine speed and is intrinsic
// to the algorithm.) Bounded-depth segments keep per-symbol blast bounded so linear is the target.
//
// The estimator is BEST-of-N, not median-of-N. Preemption on a shared runner can only ever ADD
// time to a sample, so the fastest observed pass is the closest estimate of the algorithm's real
// cost and the noise is one-sided. A median still carries that noise whenever half the samples are
// disturbed, which is how a genuinely linear pass measured 3.40× on ubuntu (43.8ms vs 12.9ms) and
// reddened ci.yml while check.yml stayed green. Simulated over 200 trials with a third of samples
// stalled 3×, best-of-9 never exceeded the 3.3× budget on a linear pass and exceeded it on every
// quadratic one — a median-of-9 falsely failed 37/200 linear trials. The budget itself is
// UNCHANGED: this fixes the estimator, it does not widen the promise.
test('lens-core: full-file pass scales ~linearly (2N pass ≈ 2× the N pass) (#38)', () => {
  const SEG = 16;
  const mk = (N) => {
    const nodes = [], edges = [];
    for (let i = 0; i < N; i++) {
      nodes.push({ id: 'f' + i, label: 'f' + i, kind: 'function', file: 'big.js', line: i + 1 });
      if (i % SEG !== 0) edges.push({ from: 'f' + i, to: 'f' + (i - 1), kind: 'call' });
    }
    return { meta: { root: '/r' }, nodes, edges };
  };
  const gN = mk(15000), g2N = mk(30000);
  const passMs = (g) => { const ix = buildLensIndex(g); const t = performance.now(); const L = lensesForFile(ix, 'big.js'); return [performance.now() - t, L.length]; };
  for (let w = 0; w < 3; w++) { passMs(gN); passMs(g2N); } // JIT warmup
  const pN = [], p2 = [];
  for (let r = 0; r < 9; r++) {
    const [a, la] = passMs(gN); pN.push(a); assert.equal(la, 15000, 'N pass lenses every symbol');
    const [b, lb] = passMs(g2N); p2.push(b); assert.equal(lb, 30000, '2N pass lenses every symbol');
  }
  const best = (xs) => Math.min(...xs);
  const ratio = best(p2) / best(pN);
  // measured ≈2.0–2.3× locally; ≤3.3 clears linear+noise while still failing a ~4× quadratic pass.
  assert.ok(ratio <= 3.3, `2N pass ${best(p2).toFixed(1)}ms was ${ratio.toFixed(2)}× the ${best(pN).toFixed(1)}ms N pass (linear budget 3.3×; quadratic would be ~4×)`);
});

// The de-flake above is only sound if the budget still CATCHES the regression it exists for. A
// timing test that cannot fail is worse than no test: it reports green forever. This runs the same
// best-of-9 estimator over a deliberately quadratic pass built from the same lens index, and
// asserts it breaches 3.3× — so the estimator change cannot quietly turn finding #38's gate off.
test('lens-core: the linear-scaling estimator still fails a quadratic pass (#38 able-to-fail)', () => {
  const mkNodes = (N) => {
    const nodes = [];
    for (let i = 0; i < N; i++) nodes.push({ id: 'f' + i, label: 'f' + i, kind: 'function', file: 'big.js', line: i + 1 });
    return { meta: { root: '/r' }, nodes, edges: [] };
  };
  // A quadratic stand-in for a regressed pass: every symbol scans every symbol once.
  const quadraticPassMs = (g) => {
    const ix = buildLensIndex(g);
    const ids = ix.byFile ? Object.keys(g.nodes) : g.nodes.map((n) => n.id);
    const t = performance.now();
    let acc = 0;
    for (let i = 0; i < ids.length; i++) for (let j = 0; j < ids.length; j++) acc += (i ^ j) & 1;
    return [performance.now() - t, acc];
  };
  const gN = mkNodes(3000), g2N = mkNodes(6000);
  for (let w = 0; w < 2; w++) { quadraticPassMs(gN); quadraticPassMs(g2N); }
  const pN = [], p2 = [];
  for (let r = 0; r < 9; r++) { pN.push(quadraticPassMs(gN)[0]); p2.push(quadraticPassMs(g2N)[0]); }
  const best = (xs) => Math.min(...xs);
  const ratio = best(p2) / best(pN);
  assert.ok(ratio > 3.3, `a quadratic pass must breach the 3.3x budget, but measured ${ratio.toFixed(2)}x — the gate can no longer fail`);
});
