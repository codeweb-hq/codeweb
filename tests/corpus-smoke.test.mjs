// QA-01: the decisions bench/corpus-smoke.mjs makes per corpus repo, as pure functions over fake
// rows: the diagnostic budget, the CORPUS_EXPECT_GATE_PASS switch, and the per-row verdict. The
// end-to-end runs against real git repos are slow, so they live in bench/corpus-smoke.e2e.mjs and
// run in the corpus-smoke CI job.

import './helpers.mjs'; // T1.6 R7: the suite's shared temp HOME (never the real ~/.codeweb)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checkBudget, expectGatePassFrom, rowResult } from '../bench/corpus-smoke.mjs';

test('checkBudget: over the total, a new code, or more of a known code each fail; less passes', () => {
  const budget = { diagnosticCount: 10, sampleByCode: { 'ambiguous-call-target': 4 } };
  assert.deepEqual(checkBudget({ diagnosticCount: 10, sampleByCode: { 'ambiguous-call-target': 4 } }, budget), []);
  assert.deepEqual(checkBudget({ diagnosticCount: 3, sampleByCode: {} }, budget), []);
  assert.match(checkBudget({ diagnosticCount: 11, sampleByCode: {} }, budget).join(), /11 diagnostics > budget 10/);
  assert.match(checkBudget({ diagnosticCount: 5, sampleByCode: { 'ambiguous-call-target': 5 } }, budget).join(), /ambiguous-call-target 5 > budget 4/);
  assert.match(checkBudget({ diagnosticCount: 5, sampleByCode: { 'unresolved-decorator': 1 } }, budget).join(), /unresolved-decorator.*not in budget/);
  assert.match(checkBudget({ diagnosticCount: 0, sampleByCode: {} }, undefined).join(), /no budget/);
});

test('expectGatePassFrom: enforce unless CORPUS_EXPECT_GATE_PASS=0, never while writing budgets', () => {
  assert.equal(expectGatePassFrom({}, false), true, 'unset means enforce');
  assert.equal(expectGatePassFrom({ CORPUS_EXPECT_GATE_PASS: '1' }, false), true);
  assert.equal(expectGatePassFrom({ CORPUS_EXPECT_GATE_PASS: '0' }, false), false);
  assert.equal(expectGatePassFrom({ CORPUS_EXPECT_GATE_PASS: '1' }, true), false, '--write-budgets only measures');
});

const row = (over = {}) => ({ repo: 'r', problems: [], recorded: [], ...over });

test('rowResult: gate exits fail only when gate pass is expected; otherwise they are recorded', () => {
  const exits = row({ recorded: ['self-diff exit 2', 'no-op ci-gate exit 2'] });
  assert.equal(rowResult(exits, true), 'FAIL');
  assert.equal(rowResult(exits, false), 'recorded');
  assert.equal(rowResult(row(), true), 'pass');
  assert.equal(rowResult(row(), false), 'pass');
});

test('rowResult: setup errors and budget, pin or extraction problems fail in either mode', () => {
  for (const expect of [true, false]) {
    assert.equal(rowResult(row({ setup: 'axios is at 0000000, not at its pinned a209bfb' }), expect), 'FAIL');
    assert.equal(rowResult(row({ problems: ['68 diagnostics > budget 67'] }), expect), 'FAIL');
    assert.equal(rowResult(row({ problems: ['extraction failed (exit 1)'], recorded: ['self-diff exit 2'] }), expect), 'FAIL');
  }
});
