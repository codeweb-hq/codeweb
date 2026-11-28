// OPS-03 (T2.6): the gate's cross-name copy pass. Each guard in findCopies, and the "old code under
// a new id" check in diffGraphs, has a case here that fails when the guard is removed.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { findCopies, diffGraphs, RENAME_CAP } from '../scripts/lib/diff-core.mjs';
import { buildIndex, normalizeGraph } from '../scripts/lib/graph-ops.mjs';
import { sourceReader } from '../scripts/lib/cli.mjs';
import { tmpDir, cleanup, writeTree } from './helpers.mjs';

const fn = (file, label, line, loc) => ({ id: `${file}:${label}`, label, kind: 'function', file, line, loc, exports: true, domain: 'd' });
const graphOf = (root, nodes) => normalizeGraph({ meta: { root, target: 'src' }, nodes, edges: [], domains: [], overlaps: [] });
const copiesIn = (root, nodes, added) => {
  const g = graphOf(root, nodes);
  return findCopies(g, buildIndex(g), added, sourceReader(root));
};

const RECORDS = (name) => `export function ${name}(rows) {
  const out = [];
  for (const row of rows) {
    if (!row || typeof row !== 'object') continue;
    const id = String(row.id || '').trim();
    if (!id) continue;
    const label = (row.label || id).toLowerCase();
    const tags = Array.isArray(row.tags) ? row.tags.filter(Boolean) : [];
    out.push({ id, label, tags, score: Number(row.score) || 0 });
  }
  out.sort((x, y) => y.score - x.score);
  return out;
}
`;

test('findCopies: a pasted body under a new name is a copy (control for the guards below)', () => {
  const root = tmpDir('cw-copy-');
  try {
    writeTree(root, { 'one.js': RECORDS('normalizeRecords'), 'two.js': RECORDS('cleanRecords') });
    const found = copiesIn(root, [fn('one.js', 'normalizeRecords', 1, 13), fn('two.js', 'cleanRecords', 1, 13)], ['two.js:cleanRecords']);
    assert.equal(found.length, 1);
    assert.equal(found[0].dupOf, 'one.js:normalizeRecords');
    assert.equal(found[0].basis, 'token');
  } finally { cleanup(root); }
});

test('findCopies: a body under 5 lines is never a copy, however many tokens it has', () => {
  const short = (name) => `export function ${name}(x) {\n  return [x.alpha, x.beta, x.gamma, x.delta, x.epsilon, x.zeta, x.eta, x.theta, x.iota, x.kappa].filter(Boolean).map(String).join(',');\n}\n`;
  const root = tmpDir('cw-copy-');
  try {
    writeTree(root, { 'one.js': short('pickAll'), 'two.js': short('gatherAll') });
    const nodes = [fn('one.js', 'pickAll', 1, 3), fn('two.js', 'gatherAll', 1, 3)];
    assert.deepEqual(copiesIn(root, nodes, ['two.js:gatherAll']), [], 'a 3-line copy is below the size floor');
  } finally { cleanup(root); }
});

test('findCopies: a body with fewer than 20 token shingles is never a copy', () => {
  const tiny = (name) => `export function ${name}(a) {\n  if (!a) {\n    return 0;\n  }\n  return a;\n}\n`;
  const root = tmpDir('cw-copy-');
  try {
    writeTree(root, { 'one.js': tiny('first'), 'two.js': tiny('second') });
    assert.deepEqual(copiesIn(root, [fn('one.js', 'first', 1, 6), fn('two.js', 'second', 1, 6)], ['two.js:second']), []);
  } finally { cleanup(root); }
});

test('findCopies: a nested function never pairs with the function that contains it', () => {
  const body = RECORDS('inner').replace('export function', 'function').split('\n').map((l) => (l ? `  ${l}` : l)).join('\n');
  const root = tmpDir('cw-copy-');
  try {
    writeTree(root, { 'one.js': `export function outer(rows) {\n${body}  return inner(rows);\n}\n` });
    const nodes = [fn('one.js', 'outer', 1, 16), { ...fn('one.js', 'inner', 2, 13), exports: false }];
    assert.deepEqual(copiesIn(root, nodes, ['one.js:outer', 'one.js:inner']), []);
  } finally { cleanup(root); }
});

test('findCopies: bodies whose lengths differ by more than 2x are never a copy', () => {
  // identical structure, different identifiers: the skeletons match at 100% whatever the length
  const pushes = (name, n, prefix) => `export function ${name}(src, out) {\n` +
    Array.from({ length: n }, (_, i) => `  if (src.${prefix}${i}) out.push(src.${prefix}${i} * ${i + 2});\n`).join('') + '  return out;\n}\n';
  const root = tmpDir('cw-copy-');
  try {
    writeTree(root, { 'one.js': pushes('collectLong', 16, 'field'), 'two.js': pushes('collectShort', 4, 'part') });
    const nodes = [fn('one.js', 'collectLong', 1, 19), fn('two.js', 'collectShort', 1, 7)];
    assert.deepEqual(copiesIn(root, nodes, ['two.js:collectShort']), []);
    // control: at a similar length the same structure is a copy
    writeTree(root, { 'one.js': pushes('collectLong', 5, 'field') });
    const same = copiesIn(root, [fn('one.js', 'collectLong', 1, 8), fn('two.js', 'collectShort', 1, 7)], ['two.js:collectShort']);
    assert.equal(same.length, 1);
    assert.equal(same[0].basis, 'structure');
  } finally { cleanup(root); }
});

test('diffGraphs: a function moved to another file is not a copy when rename detection is capped', () => {
  // more than RENAME_CAP removals skip rename detection; the moved body must still not read as new
  const b = tmpDir('cw-copy-b-'), a = tmpDir('cw-copy-a-');
  try {
    writeTree(b, { 'old.js': RECORDS('normalizeRecords'), 'keep.js': RECORDS('cleanRecords'), 'filler.js': 'x\n' });
    writeTree(a, { 'new.js': `// moved\n${RECORDS('normalizeRecords')}`, 'keep.js': RECORDS('cleanRecords') });
    const filler = Array.from({ length: RENAME_CAP + 1 }, (_, i) => fn('filler.js', `f${i}`, 1, 1));
    const before = graphOf(b, [fn('old.js', 'normalizeRecords', 1, 13), fn('keep.js', 'cleanRecords', 1, 13), ...filler]);
    const after = graphOf(a, [fn('new.js', 'normalizeRecords', 2, 13), fn('keep.js', 'cleanRecords', 1, 13)]);
    const { payload, code } = diffGraphs(before, after);
    assert.equal(payload.nodes.renameCheck?.skipped, true, 'fixture must exceed the rename cap');
    assert.deepEqual(payload.overlaps.added, []);
    assert.equal(code, 0);
  } finally { cleanup(b); cleanup(a); }
});
