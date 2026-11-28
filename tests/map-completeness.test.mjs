// T2.5 (CLI-04, CLI-28): the map result reports analysis completeness, and the warning prints once.
//
// CLI-04: `codeweb . --json` and the stdout `mapped …` line said nothing about known extraction
// limits; only stderr did, so `2>/dev/null` and every --json consumer saw a confident result.
// CLI-28: the stderr warning repeated once per stage (and once per graph load in review/diff), and
// review's text output printed the same "Analysis incomplete" step twice.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { tmpDir, cleanup, writeTree, runNode, script } from './helpers.mjs';

const RUN = script('run.mjs');
const PHRASE = /analysis incomplete/gi;
const count = (text) => (text.match(PHRASE) || []).length;

// Two known limits: one recall limit (a bare `log()` with two in-package targets) and one
// unsupported same-line declaration.
const PARTIAL = {
  'src/a.js': 'export function log(x) { return x; }\n',
  'src/b.js': 'export function log(y) { return y; }\n',
  'src/c.js': 'function main() {\n  return log(1);\n}\nmain();\n',
  'src/d.js': 'const z = 1; function late() { return z; }\nexport function first() { return late(); }\n',
};
const CLEAN = {
  'src/a.js': 'export function alpha(x) { return beta(x); }\nfunction beta(y) { return y; }\n',
};

test('CLI-04: --json carries analysis {status, diagnosticCount, recallLimitCount}; stderr warns once', () => {
  const dir = tmpDir('codeweb-completeness-');
  try {
    writeTree(dir, PARTIAL);
    const ws = join(dir, 'ws');
    for (const pass of ['fresh', 'reused']) {
      const r = runNode(RUN, [join(dir, 'src'), '--out-dir', ws, '--json']);
      assert.equal(r.status, 0, r.stderr);
      const lines = r.stdout.split('\n').filter((l) => l.trim());
      assert.equal(lines.length, 1, `${pass}: one stdout line`);
      const j = JSON.parse(lines[0]);
      assert.deepEqual(j.analysis, { status: 'incomplete', diagnosticCount: 2, recallLimitCount: 1 }, pass);
      assert.equal(j.reused, pass === 'reused');
      assert.equal(count(r.stderr), 1, `${pass}: the stderr warning prints once per run:\n${r.stderr}`);
      assert.match(r.stderr, /pre-existing limits .*do not block/i, 'says pre-existing limits do not block gates (AC-41)');
    }
  } finally { cleanup(dir); }
});

test('CLI-04/CLI-28: the stdout mapped line names the limits once; 2>&1 shows the phrase once', () => {
  const dir = tmpDir('codeweb-completeness-');
  try {
    writeTree(dir, PARTIAL);
    const ws = join(dir, 'ws');
    for (const pass of ['fresh', 'reused']) {
      const r = runNode(RUN, [join(dir, 'src'), '--out-dir', ws]);
      assert.equal(r.status, 0, r.stderr);
      const mapped = r.stdout.split('\n').find((l) => /\[run\] mapped /.test(l));
      assert.ok(mapped, `${pass}: a mapped line on stdout`);
      assert.match(mapped, / · analysis incomplete \(2 limits/, pass);
      assert.match(mapped, /pre-existing limits do not block gates/, pass);
      assert.equal(count(r.stdout), 1, `${pass}: once on stdout`);
      assert.equal(count(r.stdout + r.stderr), 1, `${pass}: once across both streams:\n${r.stderr}`);
    }
  } finally { cleanup(dir); }
});

test('CLI-04: a map with no known limits reports the stable shape and no warning', () => {
  const dir = tmpDir('codeweb-completeness-');
  try {
    writeTree(dir, CLEAN);
    const ws = join(dir, 'ws');
    const j = runNode(RUN, [join(dir, 'src'), '--out-dir', ws, '--json']);
    assert.equal(j.status, 0, j.stderr);
    assert.deepEqual(JSON.parse(j.stdout).analysis, { status: 'no-known-incompleteness', diagnosticCount: 0, recallLimitCount: 0 });
    const t = runNode(RUN, [join(dir, 'src'), '--out-dir', ws]);
    assert.equal(count(t.stdout + t.stderr + j.stderr), 0);
  } finally { cleanup(dir); }
});

test('CLI-04: a --stages through-overlap run still reports analysis', () => {
  const dir = tmpDir('codeweb-completeness-');
  try {
    writeTree(dir, PARTIAL);
    const ws = join(dir, 'ws');
    const j = runNode(RUN, [join(dir, 'src'), '--out-dir', ws, '--stages', 'through-overlap', '--json']);
    assert.equal(j.status, 0, j.stderr);
    assert.equal(JSON.parse(j.stdout).analysis.status, 'incomplete');
    const t = runNode(RUN, [join(dir, 'src'), '--out-dir', ws, '--stages', 'through-overlap']);
    assert.equal(count(t.stdout), 1);
    assert.equal(count(t.stdout + t.stderr), 1);
  } finally { cleanup(dir); }
});

test('CLI-28: review prints the stderr warning once and the incomplete step once on stdout', () => {
  const dir = tmpDir('codeweb-completeness-');
  try {
    writeTree(dir, PARTIAL);
    const ws = join(dir, 'ws');
    assert.equal(runNode(RUN, [join(dir, 'src'), '--out-dir', ws]).status, 0);
    const graph = join(ws, 'graph.json');
    const r = runNode(script('review.mjs'), [graph, '--changed', 'd.js:1-2', '--before', graph]);
    assert.equal(r.status, 2, r.stderr);
    assert.equal((r.stderr.match(/analysis incomplete —/g) || []).length, 1, r.stderr);
    assert.equal((r.stdout.match(/Analysis incomplete: declarations/g) || []).length, 1, r.stdout);
  } finally { cleanup(dir); }
});

test('CLI-28: diff loads two graphs but warns once; brief text says it once', () => {
  const dir = tmpDir('codeweb-completeness-');
  try {
    writeTree(dir, PARTIAL);
    const ws = join(dir, 'ws');
    assert.equal(runNode(RUN, [join(dir, 'src'), '--out-dir', ws]).status, 0);
    const graph = join(ws, 'graph.json');
    const d = runNode(script('diff.mjs'), [graph, graph]);
    assert.equal((d.stderr.match(/analysis incomplete —/g) || []).length, 1, d.stderr);
    const b = runNode(script('brief.mjs'), [graph]);
    assert.equal(b.status, 0, b.stderr);
    assert.equal(count(b.stdout + b.stderr), 1, b.stdout + b.stderr);
  } finally { cleanup(dir); }
});
