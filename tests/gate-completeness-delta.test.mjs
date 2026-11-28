// AC-41 (CHARTER R2): completeness is scoped to the change. A diagnostic present in both snapshots,
// outside the changed files and the mapped callers/callees of changed symbols, is a pre-existing
// limit: reported, never blocking. New diagnostics, or diagnostics in changed files or neighbors,
// still give exit 2. ambiguous-call-target is a recall limit; generated/vendored files never block.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { writeFileSync } from 'node:fs';
import { runExtract } from '../scripts/extract-symbols.mjs';
import { normalizeGraph } from '../scripts/lib/graph-ops.mjs';
import { diffGraphs } from '../scripts/lib/diff-core.mjs';
import { gateComment } from '../scripts/lib/gate-md.mjs';
import { analysisSummary, scopedCompleteness } from '../scripts/lib/analysis-completeness.mjs';
import { tmpDir, cleanup, writeTree, runNode, script, fixtureGitIdentity } from './helpers.mjs';

const hasGit = spawnSync('git', ['--version'], { encoding: 'utf8' }).status === 0;
const extract = async (dir) => normalizeGraph((await runExtract({ path: dir, ctags: false, engine: 'regex' })).fragment);

// a.js carries a known unsupported layout (same-line declarations); b.js is unrelated to it.
const A_LIMIT = 'function helper() { return 1; } export function alpha() { return helper(); }\n';
const B = 'export function beta(x) {\n  return x + 1;\n}\n';
const B_EDIT = 'export function beta(x) {\n  return x + 2;\n}\nexport function gamma() {\n  return 3;\n}\n';
const B_NEW_LIMIT = 'function inner() { return 1; } export function beta(x) { return x + inner(); }\n';

async function pair(base, edit) {
  const dir = tmpDir('cw-delta-');
  writeTree(dir, base);
  const before = await extract(dir);
  writeTree(dir, edit);
  const after = await extract(dir);
  return { dir, before, after };
}

test('ac_41: a diagnostic in an untouched file with an edit elsewhere passes with a pre-existing limits note', async () => {
  const { dir, before, after } = await pair({ 'a.js': A_LIMIT, 'b.js': B }, { 'b.js': B_EDIT });
  try {
    assert.equal(before.meta.analysis.status, 'incomplete', 'fixture must carry a real diagnostic');
    assert.equal(before.meta.analysis.files['a.js'][0][0], 'unsupported-same-line-declaration', 'every diagnostic is indexed per file');
    assert.equal(analysisSummary(before.meta.analysis).files, undefined, 'answers carry the summary, not the index');
    const { payload, code } = diffGraphs(before, after);
    assert.equal(code, 0, JSON.stringify(payload.analysis));
    assert.equal(payload.ok, true);
    assert.equal(payload.verdict.ok, true);
    assert.equal(payload.status, undefined);
    assert.equal(payload.analysis.completeness, undefined);
    assert.equal(payload.analysis.checks.cycles, 'evaluated');
    const pre = payload.analysis.preExistingLimits;
    assert.equal(pre.diagnosticCount, 1);
    assert.equal(pre.diagnostics[0].file, 'a.js');
    assert.equal(pre.diagnostics[0].code, 'unsupported-same-line-declaration');
    // Identical snapshots are the no-op change: never inconclusive on pre-existing limits.
    assert.equal(diffGraphs(after, after).code, 0);
  } finally { cleanup(dir); }
});

test('ac_41: a new diagnostic in a changed file is inconclusive (exit 2)', async () => {
  const { dir, before, after } = await pair({ 'a.js': A_LIMIT, 'b.js': B }, { 'b.js': B_NEW_LIMIT });
  try {
    const { payload, code } = diffGraphs(before, after);
    assert.equal(code, 2);
    assert.equal(payload.ok, false);
    assert.equal(payload.status, 'inconclusive');
    assert.equal(payload.verdict.status, 'inconclusive');
    assert.equal(payload.analysis.completeness.status, 'incomplete');
    assert.equal(payload.analysis.completeness.cause, 'change');
    assert.equal(payload.analysis.completeness.diagnosticCount, 1, 'only the change-scoped diagnostic blocks');
    assert.equal(payload.analysis.completeness.diagnostics[0].file, 'b.js');
    assert.equal(payload.analysis.preExistingLimits.diagnostics[0].file, 'a.js', 'the untouched limit stays advisory');
  } finally { cleanup(dir); }
});

test('ac_41: a pre-existing diagnostic inside a changed file still blocks; so does a fixed one', async () => {
  const touched = await pair({ 'a.js': A_LIMIT, 'b.js': B }, { 'a.js': A_LIMIT + 'export function more() {\n  return 2;\n}\n' });
  try {
    const r = diffGraphs(touched.before, touched.after);
    assert.equal(r.code, 2);
    assert.equal(r.payload.analysis.completeness.diagnostics[0].reason, 'changed-file');
  } finally { cleanup(touched.dir); }
  const fixed = await pair({ 'a.js': A_LIMIT, 'b.js': B }, { 'a.js': 'function helper() { return 1; }\nexport function alpha() { return helper(); }\n' });
  try {
    assert.equal(diffGraphs(fixed.before, fixed.after).code, 2, 'an incomplete baseline of a changed file cannot validate the delta');
  } finally { cleanup(fixed.dir); }
});

test('ac_41: a pre-existing diagnostic in a mapped caller of a changed symbol blocks', async () => {
  const caller = "import { beta } from './b.js';\nexport function user() {\n  const v = beta(1); function local() { return 2; } return v + local();\n}\n";
  const { dir, before, after } = await pair(
    { 'b.js': B, 'c.js': caller, 'd.js': 'export function delta() {\n  return 4;\n}\n' },
    { 'b.js': "import { delta } from './d.js';\nexport function beta(x) {\n  return x + delta();\n}\n" });
  try {
    assert.ok(before.edges.some((e) => e.from === 'c.js:user' && e.to === 'b.js:beta'), 'fixture maps the caller edge');
    const { payload, code } = diffGraphs(before, after);
    assert.equal(code, 2, JSON.stringify(payload.analysis));
    assert.equal(payload.analysis.completeness.diagnostics[0].file, 'c.js');
    assert.equal(payload.analysis.completeness.diagnostics[0].reason, 'neighbor');
  } finally { cleanup(dir); }
});

// T3.1: a bare call is ambiguous only among definitions it has evidence for. c.js imports `dupe`
// through an alias the engine cannot resolve ('@/utils'), which names two files called utils.js.
const IMP = "import { dupe } from '@/utils';\n";
const DUPES = {
  'one/utils.js': 'export function dupe() {\n  return 1;\n}\n',
  'two/utils.js': 'export function dupe() {\n  return 2;\n}\n',
  'c.js': IMP + 'export function use() {\n  return dupe();\n}\n',
  'd.js': 'export function other() {\n  return 4;\n}\n',
};

test('ac_41: a persisting ambiguous-call-target outside the change is a counted recall limit (ENG-01)', async () => {
  const { dir, before, after } = await pair(DUPES, { 'd.js': 'export function other() {\n  return 5;\n}\n' });
  try {
    assert.ok(after.meta.analysis.diagnostics.some((d) => d.code === 'ambiguous-call-target'), 'fixture emits the ambiguity');
    const { payload, code } = diffGraphs(before, after);
    assert.equal(code, 0, JSON.stringify(payload.analysis));
    assert.equal(payload.analysis.preExistingLimits.recallLimits, 1);
  } finally { cleanup(dir); }
});

// Lead ruling on AC-41: an ambiguous call the change added, removed, or touched hides an edge the
// gate cannot see, so it blocks like any other change-scoped diagnostic.
test('ac_41: an ambiguous-call-target the change adds or edits blocks as new', async () => {
  const { dir, before, after } = await pair(DUPES, { 'c.js': IMP + 'export function use() {\n  return dupe() + 0;\n}\nexport function again() {\n  return dupe();\n}\n' });
  try {
    const { payload, code } = diffGraphs(before, after);
    assert.equal(code, 2, JSON.stringify(payload.analysis));
    assert.ok(payload.analysis.completeness.diagnostics.every((d) => d.code === 'ambiguous-call-target'));
    assert.ok(payload.analysis.completeness.diagnostics.some((d) => d.reason === 'new'), 'the added ambiguous call is named as new');
    const md = gateComment(payload, { graph: after });
    assert.match(md, /gate inconclusive/);
    assert.match(md, /c\.js:\d+ in `c\.js:(?:use|again)` `ambiguous-call-target` — return dupe\(\)/, 'the digest names the ambiguous call, the symbol holding it, and its code');
  } finally { cleanup(dir); }
});

// Lead ruling (zod schemas.ts): an edit ~2,400 lines from a persisting ambiguous call in the same
// file says nothing about that call. changed-file does not apply to recall limits.
test('ac_41: an edit far from a persisting ambiguous call in the same file exits 0, or 1 on a real regression', async () => {
  const pad = '// padding\n'.repeat(40);
  const c = (farBody) => `${IMP}export function use() {\n  return dupe();\n}\n${pad}function helper() {\n  return 7;\n}\nexport function far() {\n  ${farBody}\n}\n`;
  const base = { ...DUPES, 'c.js': c('return helper();') };
  const quiet = await pair(base, { 'c.js': c('return helper() + 1;') });
  try {
    const { payload, code } = diffGraphs(quiet.before, quiet.after);
    assert.equal(code, 0, JSON.stringify(payload.analysis));
    assert.equal(payload.analysis.preExistingLimits.recallLimits, 1);
  } finally { cleanup(quiet.dir); }
  const lost = await pair(base, { 'c.js': c('return 1;') });
  try {
    const { payload, code } = diffGraphs(lost.before, lost.after);
    assert.equal(code, 1, 'helper lost its only caller: a real regression, not inconclusive: ' + JSON.stringify(payload.analysis));
    assert.equal(payload.status, undefined);
    assert.equal(payload.analysis.preExistingLimits.recallLimits, 1);
  } finally { cleanup(lost.dir); }
});

test('ac_41: removing the only (ambiguous) call to a function is inconclusive, not a silent pass (verifier slug repro)', async () => {
  const slug = (n) => `function normalizeSlug(s) {\n  return s.trim() + '${n}';\n}\nexport function keep${n}() {\n  return 1;\n}\n`;
  const { dir, before, after } = await pair(
    { 'src/a/slug.js': slug('a'), 'src/b/slug.js': slug('b'), 'src/slugUse.js': "import { normalizeSlug } from '@/slug';\nexport function useSlug(s) {\n  return normalizeSlug(s);\n}\n" },
    { 'src/slugUse.js': "import { normalizeSlug } from '@/slug';\nexport function useSlug(s) {\n  return s;\n}\n" });
  try {
    assert.ok(before.meta.analysis.diagnostics.some((d) => d.code === 'ambiguous-call-target' && d.file === 'src/slugUse.js'), 'base call is ambiguous');
    const { payload, code } = diffGraphs(before, after);
    assert.equal(code, 2, JSON.stringify(payload.analysis));
    const [d] = payload.analysis.completeness.diagnostics;
    assert.equal(d.code, 'ambiguous-call-target'); assert.equal(d.snapshot, 'before'); assert.equal(d.file, 'src/slugUse.js');
    assert.equal(payload.verdict.status, 'inconclusive');
  } finally { cleanup(dir); }
});

// meta.sources absent and nodes identical: the change scope is empty, so only the `new` reason can
// block. Also covers a persisting ambiguous call inside a changed symbol's span.
test('ac_41: the new reason blocks on its own; a persisting ambiguous call in a changed symbol blocks', () => {
  const node = (id, line, loc) => ({ id, label: id.split(':')[1], kind: 'function', file: id.split(':')[0], line, loc, exports: true, domain: '', summary: '' });
  const graph = (nodes, files) => normalizeGraph({ meta: { root: '/nonexistent', analysis: { status: 'incomplete', diagnosticCount: Object.values(files).flat().length, diagnostics: [], files } }, nodes, edges: [], overlaps: [] });
  const amb = ['ambiguous-call-target', 2, 'k-amb'], gap = ['unresolved-lexical-call', 5, 'k-gap'];
  const before = graph([node('x.js:f', 1, 3), node('y.js:g', 4, 3)], { 'x.js': [amb] });
  const after = graph([node('x.js:f', 1, 3), node('y.js:g', 4, 3)], { 'x.js': [amb], 'y.js': [gap] });
  const fresh = diffGraphs(before, after);
  assert.equal(fresh.code, 2, JSON.stringify(fresh.payload.analysis));
  assert.deepEqual(fresh.payload.analysis.completeness.diagnostics.map((d) => [d.file, d.reason]), [['y.js', 'new']]);
  assert.equal(fresh.payload.analysis.preExistingLimits.recallLimits, 1, 'the untouched ambiguous call stays a recall limit');
  // A changed symbol's file normally counts as changed; with an explicit scope naming only the
  // symbol (as a caller may), the ambiguous call inside its span still blocks.
  const touched = scopedCompleteness(before, before, { changedSymbols: new Set(['x.js:f']) });
  assert.equal(touched.blocking.diagnostics[0].reason, 'changed-symbol');
  assert.equal(scopedCompleteness(before, before, { changedSymbols: new Set(['y.js:g']) }).blocking, null, 'outside that span it stays a recall limit');
});

// T3.1 (ENG-31): an unresolved identifier or broken import is a dropped call, so it is a recall limit
// like an ambiguous one — an unrelated edit in its file does not block; a new one does, and the
// blocking location names the symbol that holds it.
test('ac_41: unresolved-identifier and unresolved-import are recall limits; a new one blocks naming its caller', () => {
  const node = (id, line, loc) => ({ id, label: id.split(':')[1], kind: 'function', file: id.split(':')[0], line, loc, exports: true, domain: '', summary: '' });
  const graph = (files) => normalizeGraph({ meta: { root: '/nonexistent', analysis: { status: 'incomplete', diagnosticCount: Object.values(files).flat().length, diagnostics: [], files } }, nodes: [node('b.js:runB', 1, 3), node('b.js:other', 5, 3)], edges: [], overlaps: [] });
  const persisting = graph({ 'b.js': [['unresolved-identifier', 2, 'k-id'], ['unresolved-import', 2, 'k-imp']] });
  const sameFileEdit = scopedCompleteness(persisting, persisting, { changedFiles: new Set(['b.js']), changedSymbols: new Set(['b.js:other']) });
  assert.equal(sameFileEdit.blocking, null, 'an edit elsewhere in b.js does not block on a persisting dropped call');
  assert.equal(sameFileEdit.preExisting.recallLimits, 2);
  const fresh = scopedCompleteness(graph({}), graph({ 'b.js': [['unresolved-identifier', 2, 'k-id']] }), {});
  assert.deepEqual(fresh.blocking.diagnostics.map((d) => [d.reason, d.symbol]), [['new', 'b.js:runB']]);
});

// The removed reason on its own: identical nodes/edges and no meta.sources leave the change scope
// empty, so only `removed` can block an ambiguous call that disappeared (e.g. it resolved because
// another definition was deleted).
test('ac_41: an ambiguous call that disappears blocks as removed', () => {
  const node = (id) => ({ id, label: id.split(':')[1], kind: 'function', file: id.split(':')[0], line: 1, loc: 3, exports: true, domain: '', summary: '' });
  const graph = (files) => normalizeGraph({ meta: { root: '/nonexistent', analysis: { status: Object.keys(files).length ? 'incomplete' : 'no-known-incompleteness', diagnosticCount: Object.values(files).flat().length, diagnostics: [], ...(Object.keys(files).length ? { files } : {}) } }, nodes: [node('c.js:use')], edges: [], overlaps: [] });
  const before = graph({ 'c.js': [['ambiguous-call-target', 2, 'k-amb']] }), after = graph({});
  const r = diffGraphs(before, after);
  assert.equal(r.code, 2, JSON.stringify(r.payload.analysis));
  assert.deepEqual(r.payload.analysis.completeness.diagnostics.map((d) => [d.snapshot, d.reason]), [['before', 'removed']]);
});

test('ac_41: the digest prints each blocking location once, with its code', () => {
  const d = { snapshot: 'after', code: 'ambiguous-call-target', file: 'c.js', line: 2, evidence: 'return dupe() + dupe();', reason: 'new' };
  const p = { before: 'b', after: 'a', ok: false, status: 'inconclusive', nodes: { added: [], removed: [], renamed: [] }, edges: { added: 0, removed: 0 }, crossDomainEdges: { delta: 0 },
    cycles: { added: [], removed: [] }, overlaps: { added: [], removed: [] }, orphans: { added: [], removed: [] }, regressions: [],
    analysis: { completeness: { status: 'incomplete', cause: 'change', diagnosticCount: 2, diagnostics: [d, { ...d, snapshot: 'before' }] } } };
  assert.equal(gateComment(p).split('\n').filter((l) => l.includes('c.js:2')).length, 1);
  const two = { ...p, analysis: { completeness: { ...p.analysis.completeness, diagnostics: [d, { ...d, code: 'unresolved-lexical-call' }] } } };
  const lines = gateComment(two).split('\n').filter((l) => l.includes('c.js:2'));
  assert.equal(lines.length, 2, 'two codes at one location are two lines');
  assert.match(lines[0], /`ambiguous-call-target`/); assert.match(lines[1], /`unresolved-lexical-call`/);
});

test('ac_41: diagnostics in generated or vendored files never block', async () => {
  const { dir, before, after } = await pair({ 'b.js': B, 'generated/out.js': 'export function g() {\n  return 1;\n}\n' },
    { 'generated/out.js': 'function x() { return 1; } export function g() { return x(); }\n' });
  try {
    const { payload, code } = diffGraphs(before, after);
    assert.equal(code, 0, JSON.stringify(payload.analysis));
    assert.equal(payload.analysis.preExistingLimits.excluded, 1);
  } finally { cleanup(dir); }
});

test('ac_41: on-incomplete fail makes pre-existing limits block, labelled as the cause', async () => {
  const { dir, before, after } = await pair({ 'a.js': A_LIMIT, 'b.js': B }, { 'b.js': B_EDIT });
  try {
    const { payload, code } = diffGraphs(before, after, { onIncomplete: 'fail' });
    assert.equal(code, 2);
    assert.equal(payload.verdict.status, 'inconclusive');
    assert.equal(payload.analysis.completeness.cause, 'pre-existing');
  } finally { cleanup(dir); }
});

test('ac_41: the digest lists pre-existing limits under their own heading with target-prefixed paths for both snapshots (OPS-32)', async () => {
  const { dir, before, after } = await pair({ 'a.js': A_LIMIT, 'b.js': B }, { 'b.js': B_EDIT });
  try {
    const { payload } = diffGraphs(before, after);
    const md = gateComment(payload, { graph: after, source: { target: 'site' } });
    assert.match(md, /no structural regressions/);
    assert.match(md, /\*\*Pre-existing analysis limits \(not blocking\)\*\*/);
    assert.match(md, /site\/a\.js:1/);
    const blocking = diffGraphs(after, before).payload; // reversed: b.js changed; before side samples render too
    const md2 = gateComment({ ...blocking, analysis: { ...blocking.analysis, completeness: { status: 'incomplete', diagnosticCount: 1, diagnostics: [{ snapshot: 'before', code: 'x', file: 'assets/livemap.js', line: 20, evidence: 'e' }] } }, status: 'inconclusive', ok: false }, { source: { target: 'site', repositoryUrl: 'https://github.com/a/b', ref: 'f'.repeat(40) } });
    assert.match(md2, /before: site\/assets\/livemap\.js:20/);
    assert.doesNotMatch(md2, /blob\/f+\/site\/assets\/livemap\.js/, 'before locations are never linked to the head commit');
  } finally { cleanup(dir); }
});

test('ac_41: the gate footer carries the sponsor link on a pass only (CHARTER R5)', () => {
  const base = { before: 'before', after: 'after', nodes: { added: [], removed: [], renamed: [] }, edges: { added: 0, removed: 0 }, crossDomainEdges: { delta: 0 },
    cycles: { added: [], removed: [] }, overlaps: { added: [], removed: [] }, orphans: { added: [], removed: [] }, regressions: [], analysis: {} };
  const sponsor = /github\.com\/sponsors\//;
  assert.match(gateComment({ ...base, ok: true }), sponsor);
  assert.doesNotMatch(gateComment({ ...base, ok: false, regressions: ['1 new dependency cycle(s)'] }), sponsor);
  assert.doesNotMatch(gateComment({ ...base, ok: false, status: 'inconclusive' }), sponsor);
  for (const md of [gateComment({ ...base, ok: false, status: 'inconclusive' }), gateComment({ ...base, ok: true })]) {
    assert.match(md, /map your own repo with codeweb/, 'attribution stays unconditional');
  }
});

function gitRepo(files) {
  const repo = tmpDir('cw-delta-git-');
  const git = (...args) => {
    const r = spawnSync('git', ['-C', repo, ...args], { encoding: 'utf8' });
    if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`);
    return r;
  };
  git('init', '-q');
  const id = fixtureGitIdentity();
  git('config', 'user.email', id.email); git('config', 'user.name', id.name); git('config', 'commit.gpgsign', 'false');
  writeTree(repo, files);
  git('add', '-A'); git('commit', '-q', '-m', 'base');
  return { repo, base: git('rev-parse', 'HEAD').stdout.trim() };
}

test('ac_41: ci-gate passes an unrelated edit over a pre-existing limit; on-incomplete fail blocks it unless report-only', { skip: hasGit ? false : 'git not available' }, () => {
  const { repo, base } = gitRepo({ 'src/a.js': A_LIMIT, 'src/b.js': B });
  try {
    const gate = (args = [], env = {}) => runNode(script('ci-gate.mjs'), ['--base', base, '--repo', repo, '--target', 'src', ...args], { env });
    const noop = gate();
    assert.equal(noop.status, 0, 'a no-op change passes: ' + noop.stdout + noop.stderr);
    writeTree(repo, { 'src/b.js': B_EDIT });
    const r = gate();
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /no structural regressions/);
    assert.match(r.stdout, /Pre-existing analysis limits/);
    assert.match(r.stdout, /src\/a\.js:1/);
    const strict = gate(['--on-incomplete', 'fail']);
    assert.equal(strict.status, 2, strict.stdout + strict.stderr);
    assert.match(strict.stdout, /gate inconclusive/);
    assert.equal(gate([], { CODEWEB_ON_INCOMPLETE: 'fail' }).status, 2, 'the env var selects the same control');
    const relaxed = gate(['--on-incomplete', 'fail', '--report-only']);
    assert.equal(relaxed.status, 0, 'report-only covers exit 2 when the cause is pre-existing limits only: ' + relaxed.stderr);
    assert.match(relaxed.stderr, /report-only/);
    assert.equal(gate(['--on-incomplete', 'maybe']).status, 2, 'an unknown value is a usage error');
    writeTree(repo, { 'src/b.js': B_NEW_LIMIT });
    const fresh = gate(['--report-only']);
    assert.equal(fresh.status, 2, 'a new limit in the change is not relaxed by report-only: ' + fresh.stdout);
  } finally { cleanup(repo); }
});

test('ac_41: review with gate:true is scoped too, and inconclusive when nothing changed is mapped (MCP-11)', async () => {
  const dir = tmpDir('cw-delta-review-');
  try {
    writeTree(dir, { 'a.js': A_LIMIT, 'b.js': B });
    const gp = join(dir, 'graph.json');
    writeFileSync(gp, JSON.stringify(await extract(dir)));
    const scoped = runNode(script('review.mjs'), [gp, '--changed', 'b.js', '--gate', '--json']);
    assert.equal(scoped.status, 0, scoped.stdout + scoped.stderr);
    assert.equal(JSON.parse(scoped.stdout).verdict.ok, true);
    const touching = runNode(script('review.mjs'), [gp, '--changed', 'a.js', '--gate', '--json']);
    assert.equal(touching.status, 2, 'a limit inside the changed file stays inconclusive');
    const missing = runNode(script('review.mjs'), [gp, '--changed', 'does-not-exist.js', '--gate', '--json']);
    assert.equal(missing.status, 2, missing.stdout + missing.stderr);
    const p = JSON.parse(missing.stdout);
    assert.notEqual(p.verdict.ok, true);
    assert.equal(p.verdict.status, 'inconclusive');
    assert.match(p.summary, /does-not-exist\.js/);
  } finally { cleanup(dir); }
});

test('ac_41: fitness with zero rules reports a vacuous pass, not ok:true (MCP-27)', () => {
  const dir = tmpDir('cw-delta-fitness-');
  try {
    const gp = join(dir, 'graph.json'), rules = join(dir, 'codeweb.rules.json');
    writeFileSync(gp, JSON.stringify({ meta: { target: 't' }, nodes: [], edges: [], overlaps: [] }));
    writeFileSync(rules, JSON.stringify({ roles: [] }));
    const r = runNode(script('fitness.mjs'), [gp, '--rules', rules, '--json']);
    assert.equal(r.status, 0, r.stderr);
    const p = JSON.parse(r.stdout);
    assert.notEqual(p.ok, true);
    assert.equal(p.status, 'no-rules');
  } finally { cleanup(dir); }
});

test('ac_41: the 2,000-line loc cap is reported on the node and in meta (ENG-28)', async () => {
  const dir = tmpDir('cw-delta-loc-');
  try {
    writeTree(dir, { 'h.js': 'export function huge() {\n' + '  let x = 1;\n'.repeat(3000) + '}\n' });
    const { fragment, banner } = await runExtract({ path: dir, ctags: false, engine: 'regex' });
    const huge = fragment.nodes.find((n) => n.id === 'h.js:huge');
    assert.equal(huge.loc, 2000);
    assert.equal(huge.locCapped, 3002, 'the true span is kept beside the capped loc');
    assert.equal(fragment.meta.locCapped, 1);
    assert.match(banner, /capped 1 symbol span/);
  } finally { cleanup(dir); }
});

// T2.6 (T2.3 verifier): the change neighborhood is callers and callees. An import binds a name and
// runs nothing, and a module-level caller is only the file's top-level code, so neither pulls the
// rest of that file's diagnostics into the change.
const H_LIMIT = 'export class Headers {\n  build(src) {\n    let obj = Object.create(null),\n      n = 0;\n    for (const k of Object.keys(src)) { obj[k] = src[k]; n++; }\n    return n ? obj : null;\n  }\n}\n';
const TRIM = 'export function trim(v) {\n  return String(v).trim();\n}\n';
const TRIM_EDIT = "export function trim(v) {\n  return String(v ?? '').trim();\n}\n";

test('ac_41: a new import of a symbol does not pull that symbol\'s diagnostics into the change', async () => {
  const { dir, before, after } = await pair({ 'h.js': H_LIMIT, 'u.js': TRIM }, { 'u.js': "import { Headers } from './h.js';\n" + TRIM });
  try {
    assert.ok(before.meta.analysis.files['h.js'], 'fixture must carry a diagnostic inside Headers.build');
    const { payload, code } = diffGraphs(before, after);
    assert.equal(code, 0, JSON.stringify(payload.analysis));
    assert.equal(payload.analysis.preExistingLimits.diagnostics[0].file, 'h.js');
  } finally { cleanup(dir); }
});

test('ac_41: a module-level caller covers only top-level code, not the file\'s other symbols', async () => {
  const main = "import { trim } from './u.js';\n" + H_LIMIT.replace('export class', 'class') + "trim(' x ');\n";
  const inside = await pair({ 'u.js': TRIM, 'm.js': main }, { 'u.js': TRIM_EDIT });
  try {
    const { payload, code } = diffGraphs(inside.before, inside.after);
    assert.equal(code, 0, JSON.stringify(payload.analysis));
  } finally { cleanup(inside.dir); }
  // control: the same diagnostic in the caller's top-level code still blocks
  const top = await pair({ 'u.js': TRIM, 'm.js': "import { trim } from './u.js';\nlet a = trim(' x '),\n  b = 2;\n" }, { 'u.js': TRIM_EDIT });
  try {
    assert.ok(top.before.meta.analysis.files['m.js'], 'control must carry a top-level diagnostic');
    const { payload, code } = diffGraphs(top.before, top.after);
    assert.equal(code, 2, JSON.stringify(payload.analysis));
    assert.equal(payload.analysis.completeness.diagnostics[0].reason, 'neighbor');
  } finally { cleanup(top.dir); }
});

test('ac_41: a pre-existing diagnostic in a renamed file stays pre-existing', async () => {
  const user = (p) => `import { Headers } from '${p}';\nexport function make() {\n  return new Headers().build({ a: 1 });\n}\n`;
  const dir = tmpDir('cw-delta-');
  try {
    writeTree(dir, { 'h.js': H_LIMIT, 'u.js': user('./h.js') });
    const before = await extract(dir);
    spawnSync('mv', [join(dir, 'h.js'), join(dir, 'headers.js')]);
    writeTree(dir, { 'u.js': user('./headers.js') });
    const after = await extract(dir);
    const { payload, code } = diffGraphs(before, after);
    assert.equal(code, 0, JSON.stringify(payload.analysis));
    assert.equal(payload.analysis.preExistingLimits.diagnostics[0].file, 'headers.js');
  } finally { cleanup(dir); }
});

// T3.1 verifier (axios transformRequest): `new FormData(data)` is a global, not a call into the test
// file that stubs FormData, so an unrelated edit inside the function stays conclusive.
test('ac_41: an edit inside a function that constructs a web global is not inconclusive', async () => {
  const fn = (extra) => `export function transformRequest(data) {\n${extra}  return new FormData(data);\n}\n`;
  const { dir, before, after } = await pair(
    { 'package.json': '{"name":"g","type":"module"}\n', 'lib/transform.js': fn(''), 'tests/fd.test.js': 'class FormData {}\ntest("x", () => new FormData());\n' },
    { 'lib/transform.js': fn('  const unused = 1;\n') });
  try {
    const { payload, code } = diffGraphs(before, after);
    assert.equal(code, 0, JSON.stringify(payload.analysis));
  } finally { cleanup(dir); }
});

// T3.1 verifier: recall limits now count unresolved names as well as ambiguous ones; the copy says so.
test('ac_41: the recall-limit note names dropped calls, not only ambiguous targets', async () => {
  const { dir, before, after } = await pair(DUPES, { 'd.js': 'export function other() {\n  return 5;\n}\n' });
  try {
    const { payload } = diffGraphs(before, after);
    const md = gateComment(payload, { graph: after });
    assert.match(md, /1 call\(s\) dropped from the map: no unique target with import or package evidence \(recall limit\)/);
    assert.doesNotMatch(md, /ambiguous call target\(s\)/);
    const b = join(dir, 'before.json'), a = join(dir, 'after.json');
    writeFileSync(b, JSON.stringify(before)); writeFileSync(a, JSON.stringify(after));
    const r = runNode(script('diff.mjs'), [b, a]);
    assert.match(r.stdout, /recall limit: 1 call\(s\) dropped from the map: no unique target with import or package evidence/, r.stdout + r.stderr);
  } finally { cleanup(dir); }
});
