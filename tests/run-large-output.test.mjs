// UX-01 (buffer half), T4.2: run.mjs must survive a stage whose output is bigger than a pipe
// buffer. The optimize stage used to be captured through execFileSync's default 1 MiB maxBuffer;
// a real Python repo produced a 19.9 MB payload, the capture died with ENOBUFS, run.mjs exited 1
// with no report.html, and the truncated JSON (about 1 MB) was dumped to the terminal.
// The fixture below makes optimize's JSON exceed 2 MB: 400 body-identical duplicate pairs whose
// symbol names are 1000 characters long, so every opportunity carries several KB of ids and copy.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, statSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { runNode, tmpDir, cleanup, writeTree, script } from './helpers.mjs';

const GROUPS = 400;
const PAD = 'x'.repeat(1000);
const fn = (i) => `export function compute_${i}_${PAD}(items) {\n  const total = items.reduce((s, x) => s + x * ${i}, ${i});\n  const k = total % ${i + 7};\n  return [total / items.length, k, "${i}"];\n}\n`;
const FILES = {};
for (const side of ['alpha', 'beta']) {
  for (let f = 0; f * 50 < GROUPS; f++) {
    let src = '';
    for (let i = f * 50; i < Math.min(GROUPS, (f + 1) * 50); i++) src += fn(i);
    FILES[`${side}/m${f}.js`] = src;
  }
}

let SRC, WS, res;
before(() => {
  SRC = tmpDir('codeweb-bigopt-src-');
  writeTree(SRC, FILES);
  WS = tmpDir('codeweb-bigopt-ws-');
  res = runNode(script('run.mjs'), [SRC, '--target', 'bigopt', '--out-dir', WS]);
});
after(() => { cleanup(SRC); cleanup(WS); });

test('fixture premise: optimize --json on this graph prints more than 2 MB', () => {
  assert.ok(existsSync(join(WS, 'graph.json')), `graph.json missing:\n${res.stderr.slice(-2000)}`);
  const opt = runNode(script('optimize.mjs'), [join(WS, 'graph.json'), '--json']);
  assert.equal(opt.status, 0, opt.stderr);
  assert.ok(opt.stdout.length > 2 * 1024 * 1024, `optimize JSON is only ${opt.stdout.length} bytes`);
});

test('run.mjs finishes and writes report.html when optimize output exceeds 2 MB', () => {
  assert.equal(res.status, 0, `run.mjs exited ${res.status}:\n${res.stderr.slice(-2000)}`);
  assert.ok(existsSync(join(WS, 'report.html')), 'report.html was not written');
  assert.ok(statSync(join(WS, 'report.html')).size > 5000, 'report.html has real content');
});

test('the optimize payload never reaches the terminal', () => {
  assert.ok(res.stderr.length < 64 * 1024, `stderr is ${res.stderr.length} bytes; the stage output was dumped`);
  assert.doesNotMatch(res.stderr, /"opportunities":\[/, 'raw optimize JSON printed on stderr');
});

test('the banner still reads optimize totals from the large payload', () => {
  assert.match(res.stdout, new RegExp(`${GROUPS} ready merge\\(s\\)`), `banner lost optimize totals:\n${res.stdout}`);
  assert.match(res.stderr, new RegExp(`codeweb optimize: ${GROUPS} actionable finding\\(s\\) · ${GROUPS} ready`), 'optimize headline missing');
});

test('optimize --json-out writes the --json payload to the file and prints nothing', () => {
  const out = join(WS, 'json-out-check.json');
  const viaFile = runNode(script('optimize.mjs'), [join(WS, 'graph.json'), '--json-out', out]);
  assert.equal(viaFile.status, 0, viaFile.stderr);
  assert.equal(viaFile.stdout, '', 'stdout stays empty with --json-out');
  const viaStdout = runNode(script('optimize.mjs'), [join(WS, 'graph.json'), '--json']);
  assert.equal(readFileSync(out, 'utf8'), viaStdout.stdout, 'file bytes equal the --json stdout bytes');
});
