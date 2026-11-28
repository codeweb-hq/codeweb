// T5.5 (SEC-22): a grammar that fails its pin is refused at load, end to end. A copy of scripts/
// with one byte flipped in the Go grammar maps a Go + TS fixture: stdout stays clean, stderr
// carries exactly one refusal line, Go falls back to the regex tier and TS still gets the AST tier.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, readFileSync, writeFileSync, symlinkSync, existsSync } from 'node:fs';
import { brotliCompressSync, brotliDecompressSync } from 'node:zlib';
import { join } from 'node:path';
import { PLUGIN_ROOT, SCRIPTS, tmpDir, cleanup, writeTree, runNode } from './helpers.mjs';

const hasRuntime = existsSync(join(PLUGIN_ROOT, 'node_modules', 'web-tree-sitter'));
const FIXTURE = {
  'src/main.go': 'package main\n\ntype S struct{}\n\nfunc (s *S) Run() int { return s.help() }\nfunc (s *S) help() int { return 1 }\n',
  'src/a.ts': 'export class P { run() { return this.v(); } v() { return 1; } }\n',
};

function mapWith(scriptsDir, dir) {
  const out = join(dir, 'frag.json');
  const r = runNode(join(scriptsDir, 'extract-symbols.mjs'), [join(dir, 'src'), '--out', out]);
  assert.equal(r.status, 0, r.stderr);
  return { ...r, frag: JSON.parse(readFileSync(out, 'utf8')) };
}
const goDispatch = (frag) => frag.edges.some((e) => e.from === 'main.go:S.Run' && e.to === 'main.go:S.help');
const tsDispatch = (frag) => frag.edges.some((e) => e.from === 'a.ts:P.run' && e.to === 'a.ts:P.v');

test('a tampered grammar is refused with one stderr line; only its language falls back to regex', { skip: hasRuntime ? false : 'web-tree-sitter not installed' }, () => {
  const dir = tmpDir('codeweb-grammar-tamper-e2e-');
  try {
    writeTree(dir, FIXTURE);
    // Control: the vendored grammars give both languages their AST dispatch edge.
    const clean = mapWith(SCRIPTS, dir);
    assert.ok(goDispatch(clean.frag) && tsDispatch(clean.frag), 'control run wires Go and TS dispatch');

    const copy = join(dir, 'scripts');
    cpSync(SCRIPTS, copy, { recursive: true });
    symlinkSync(join(PLUGIN_ROOT, 'node_modules'), join(dir, 'node_modules'), 'junction'); // web-tree-sitter resolves from the copy
    const br = join(copy, 'grammars', 'tree-sitter-go.wasm.br');
    const wasm = Buffer.from(brotliDecompressSync(readFileSync(br)));
    wasm[wasm.length - 1] ^= 1;
    writeFileSync(br, brotliCompressSync(wasm));

    const r = mapWith(copy, dir);
    assert.equal(r.stdout, '', 'stdout stays clean (the MCP server speaks JSON-RPC there)');
    const refusals = r.stderr.split('\n').filter((l) => /\bgo (grammar unavailable|engine failed to load)/.test(l));
    assert.equal(refusals.length, 1, `exactly one line reports the refusal:\n${r.stderr}`);
    assert.match(refusals[0], /^\[codeweb\] go grammar unavailable, using the regex tier: tree-sitter-go\.wasm: sha256 [0-9a-f]{64} does not match the pinned/);
    assert.ok(!goDispatch(r.frag), 'Go falls back to the regex tier (no AST dispatch edge)');
    assert.ok(tsDispatch(r.frag), 'TS still gets the AST tier');
    assert.ok(r.frag.nodes.some((n) => n.id === 'a.ts:P.run'), 'TS methods keep their AST-qualified ids');
    assert.equal(r.frag.meta.astEngine, undefined, 'a run with a refused grammar carries no AST stamp');
  } finally { cleanup(dir); }
});

test('a grammar whose ABI differs from its pin is refused the same way', { skip: hasRuntime ? false : 'web-tree-sitter not installed' }, () => {
  const dir = tmpDir('codeweb-grammar-abi-e2e-');
  try {
    writeTree(dir, FIXTURE);
    const copy = join(dir, 'scripts');
    cpSync(SCRIPTS, copy, { recursive: true });
    symlinkSync(join(PLUGIN_ROOT, 'node_modules'), join(dir, 'node_modules'), 'junction');
    // Same bytes, so the digest passes; the pin now claims ABI 14 for a grammar that reports 15.
    const engine = join(copy, 'lib', 'ts-engine.mjs');
    const src = readFileSync(engine, 'utf8');
    const goPin = /(go: \{ file: 'tree-sitter-go\.wasm',[^}]*abi: )15/;
    assert.match(src, goPin, 'the go pin is where this test expects it');
    writeFileSync(engine, src.replace(goPin, '$114'));

    const r = mapWith(copy, dir);
    assert.equal(r.stdout, '');
    const refusals = r.stderr.split('\n').filter((l) => /\bgo (grammar unavailable|engine failed to load)/.test(l));
    assert.equal(refusals.length, 1, `exactly one line reports the refusal:\n${r.stderr}`);
    assert.match(refusals[0], /^\[codeweb\] go grammar unavailable, using the regex tier: tree-sitter-go\.wasm: ABI 15, pinned 14/);
    assert.ok(!goDispatch(r.frag), 'Go falls back to the regex tier');
    assert.ok(tsDispatch(r.frag), 'TS still gets the AST tier');
  } finally { cleanup(dir); }
});
