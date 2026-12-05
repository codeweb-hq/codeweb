import './helpers.mjs'; // T1.6 R7: the suite's shared temp HOME (never the real ~/.codeweb)
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { PLUGIN_ROOT } from './helpers.mjs';

const read = path => readFileSync(join(PLUGIN_ROOT, path), 'utf8');
const pin = JSON.parse(read('bench/corpus.manifest.json')).find(item => item.name === 'axios');
test('AC18 current demo records pinned extraction and renderer provenance', () => {
  const graph = JSON.parse(read('docs/demo/axios.graph.json'));
  const version = JSON.parse(read('package.json')).version;
  assert.equal(graph.meta.sourceCommit, pin.sha);
  assert.equal(graph.meta.sourceUrl, `https://github.com/axios/axios/tree/${pin.sha}/lib`);
  assert.equal(graph.meta.extractorVersion, version);
  assert.equal(graph.meta.rendererVersion, version);
  assert.equal(graph.meta.extractorEngine, 'regex');
  assert.equal(graph.meta.engine, 'regex + de-hubbed dir-seeded call-cohesion clustering');
  for (const field of ['root', 'sources', 'dirs']) assert.equal(graph.meta[field], undefined);
  assert.doesNotMatch(JSON.stringify(graph), /\/workspace\/|\/home\/|\/tmp\//);
  const html = read('docs/demo/index.html');
  assert.match(html, new RegExp(pin.sha));
  assert.match(html, /source commit:/);
  assert.match(html, /extractor version:/);
  for (const name of ['brief.json', 'index-lite.json', 'stale-stamps.json', 'similar-index.json']) {
    assert.equal(existsSync(join(PLUGIN_ROOT, 'docs/demo', name)), false, 'public demo must not contain private renderer sidecar ' + name);
  }
});
test('AC18 refresh script rejects an unpinned checkout before it can overwrite the demo', () => {
  const original = read('docs/demo/axios.graph.json');
  const originalHtml = read('docs/demo/index.html');
  const help = spawnSync(process.execPath, [join(PLUGIN_ROOT, 'scripts/refresh-demo.mjs'), '--help'], { cwd: PLUGIN_ROOT, encoding: 'utf8' });
  assert.equal(help.status, 0, help.stderr);
  const bad = spawnSync(process.execPath, [join(PLUGIN_ROOT, 'scripts/refresh-demo.mjs'), '--source', '.'], { cwd: PLUGIN_ROOT, encoding: 'utf8' });
  assert.equal(bad.status, 2, bad.stderr);
  assert.match(bad.stderr, /pinned Axios commit/);
  assert.equal(read('docs/demo/axios.graph.json'), original);
  assert.equal(read('docs/demo/index.html'), originalHtml);
});
