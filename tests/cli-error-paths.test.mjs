// QA-27: the CLI error branches users hit first. Coverage showed these exits had no test: the old-
// Node guard in every bin, an unknown symbol in explain, the diff baseline and --refresh setup
// errors, and unreadable or empty coverage reports. Each must exit with its documented code and
// a sentence that says what to do, never a stack trace.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { PLUGIN_ROOT, runNode, script, tmpDir, cleanup, writeTree, readJSON } from './helpers.mjs';

const BINS = ['codeweb.mjs', 'codeweb-mcp.mjs', 'codeweb-query.mjs', 'codeweb-diff.mjs'];
// Preloaded before the bin evaluates, so the guard sees an old Node without needing one installed.
const OLD_NODE = `data:text/javascript,Object.defineProperty(process,'versions',{value:{...process.versions,node:'20.11.0'}});`;

function mapped() {
  const dir = tmpDir('codeweb-clierr-');
  writeTree(dir, {
    'src/retry.js': 'export function retryRequest(opts) {\n  return withBackoff(opts);\n}\nexport function withBackoff(o) {\n  return o;\n}\n',
  });
  const ws = join(dir, '.codeweb');
  mkdirSync(ws, { recursive: true });
  const r = runNode(script('extract-symbols.mjs'), [dir, '--no-ctags', '--out', join(ws, 'fragment.json')]);
  assert.equal(r.status, 0, r.stderr);
  const graph = join(ws, 'graph.json');
  writeFileSync(graph, JSON.stringify({ ...readJSON(join(ws, 'fragment.json')), domains: [], overlaps: [] }));
  return { dir, ws, graph };
}

const noStack = (r) => assert.doesNotMatch(r.stderr, /\n\s+at .+:\d+:\d+/, `no stack trace:\n${r.stderr}`);

for (const bin of BINS) {
  test(`bin/${bin}: an old Node gets one sentence and exit 2, before the engine loads`, () => {
    const r = spawnSync(process.execPath, ['--import', OLD_NODE, join(PLUGIN_ROOT, 'bin', bin), '--help'], { encoding: 'utf8', input: '' });
    assert.equal(r.status, 2, r.stderr);
    assert.match(r.stderr, /codeweb(-[a-z]+)? needs Node >= 22 \(you have v\d+/);
    assert.equal(r.stdout, '', 'the engine never ran, so --help printed nothing');
  });
}

test('explain: an unknown symbol exits 1 and points at concept search', () => {
  const { dir, graph } = mapped();
  try {
    const r = runNode(script('explain.mjs'), [graph, 'noSuchSymbolAnywhere']);
    assert.equal(r.status, 1, r.stderr);
    assert.match(r.stderr, /symbol not found: noSuchSymbolAnywhere/);
    assert.match(r.stderr, /codeweb find/);
    noStack(r);
  } finally { cleanup(dir); }
});

test('diff: setup errors exit 2 with a reason (bad --on-incomplete, missing baseline, unreadable or same-file --refresh baseline)', () => {
  const { dir, ws, graph } = mapped();
  try {
    const bad = runNode(script('diff.mjs'), [graph, graph, '--on-incomplete', 'maybe']);
    assert.equal(bad.status, 2);
    assert.match(bad.stderr, /--on-incomplete must be warn or fail \(got "maybe"\)/);

    const noBaseline = runNode(script('diff.mjs'), ['baseline', graph]);
    assert.equal(noBaseline.status, 2);
    assert.match(noBaseline.stderr, /no pre-edit baseline/);

    const junk = join(ws, 'junk.json');
    writeFileSync(junk, '{"nodes": "not an array"}');
    const unreadable = runNode(script('diff.mjs'), [junk, graph, '--refresh']);
    assert.equal(unreadable.status, 2);
    assert.match(unreadable.stderr, /cannot read baseline: baseline must contain nodes and edges arrays/);

    const same = runNode(script('diff.mjs'), [graph, graph, '--refresh']);
    assert.equal(same.status, 2);
    assert.match(same.stderr, /before and after must be separate files/);
    for (const r of [bad, noBaseline, unreadable, same]) noStack(r);
  } finally { cleanup(dir); }
});

test('coverage: a missing, malformed or empty report exits 2 and names the file', () => {
  const { dir, ws, graph } = mapped();
  try {
    const missing = runNode(script('coverage.mjs'), [graph, join(ws, 'absent.lcov')]);
    assert.equal(missing.status, 2);
    assert.match(missing.stderr, /coverage report unreadable: .*absent\.lcov/);

    writeFileSync(join(ws, 'bad.json'), '{ not json');
    const badJson = runNode(script('coverage.mjs'), [graph, join(ws, 'bad.json')]);
    assert.equal(badJson.status, 2);
    assert.match(badJson.stderr, /invalid coverage JSON in .*bad\.json/);

    writeFileSync(join(ws, 'empty.lcov'), 'TN:\n');
    const empty = runNode(script('coverage.mjs'), [graph, join(ws, 'empty.lcov')]);
    assert.equal(empty.status, 2);
    assert.match(empty.stderr, /no coverage records found in .*empty\.lcov/);
    for (const r of [missing, badJson, empty]) noStack(r);
  } finally { cleanup(dir); }
});
