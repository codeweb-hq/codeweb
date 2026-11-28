// T5.5 (SEC-22, PRD-24, ENG-29): grammars are read lazily, one language at a time, and each is
// verified against its pinned sha256 before web-tree-sitter sees it. The digest is computed once
// per grammar per process. Every grammar a map relied on is stamped into meta and folded into the
// scan-cache namespace, so a grammar or runtime bump can never replay stale AST products.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { brotliCompressSync, brotliDecompressSync } from 'node:zlib';
import { join } from 'node:path';
import { PLUGIN_ROOT, tmpDir, cleanup, writeTree, runNode, script } from './helpers.mjs';
import { GRAMMAR_PINS, readGrammar, grammarReadLog, loadLangEngine, _resetForTest } from '../scripts/lib/ts-engine.mjs';

const GRAMMARS = join(PLUGIN_ROOT, 'scripts', 'grammars');
const hasRuntime = existsSync(join(PLUGIN_ROOT, 'node_modules', 'web-tree-sitter'));

test('readGrammar returns the pinned upstream bytes', () => {
  _resetForTest();
  const bytes = readGrammar('go');
  assert.equal(createHash('sha256').update(bytes).digest('hex'), GRAMMAR_PINS.go.sha256);
});

test('readGrammar refuses a grammar whose bytes do not match the pin', () => {
  _resetForTest();
  const dir = tmpDir('codeweb-grammar-tamper-');
  try {
    const wasm = Buffer.from(brotliDecompressSync(readFileSync(join(GRAMMARS, 'tree-sitter-go.wasm.br'))));
    wasm[wasm.length - 1] ^= 1; // one flipped byte
    writeFileSync(join(dir, 'tree-sitter-go.wasm.br'), brotliCompressSync(wasm));
    assert.throws(() => readGrammar('go', dir), /sha256/);
  } finally { cleanup(dir); }
});

test('each grammar is read and hashed at most once per process', () => {
  _resetForTest();
  readGrammar('rust');
  readGrammar('rust');
  assert.deepEqual(grammarReadLog(), ['rust']);
});

test('loading one language engine reads only that language\'s grammar', { skip: hasRuntime ? false : 'web-tree-sitter not installed' }, async () => {
  _resetForTest();
  const eng = await loadLangEngine('go');
  assert.ok(eng, 'the go dispatch engine loads');
  assert.deepEqual(grammarReadLog(), ['go']);
});

test('a map stamps every grammar it relied on and namespaces its cache by them', { skip: hasRuntime ? false : 'web-tree-sitter not installed' }, () => {
  const dir = tmpDir('codeweb-grammar-stamp-');
  try {
    writeTree(dir, {
      'src/main.go': 'package main\n\ntype S struct{}\n\nfunc (s *S) Run() int { return s.help() }\nfunc (s *S) help() int { return 1 }\n',
      'src/util.ts': 'export function clamp(n: number): number { return n < 0 ? 0 : n; }\n',
    });
    const out = join(dir, 'frag.json');
    const cache = join(dir, 'cache.json');
    const r = runNode(script('extract-symbols.mjs'), [join(dir, 'src'), '--out', out, '--cache', cache]);
    assert.equal(r.status, 0, r.stderr);
    const meta = JSON.parse(readFileSync(out, 'utf8')).meta;
    assert.ok(meta.astEngine, 'meta.astEngine is present when the AST tier owns part of the run');
    assert.match(meta.astEngine.runtime, /^web-tree-sitter@\d/);
    assert.deepEqual(Object.keys(meta.astEngine.grammars), ['go', 'typescript'], 'only the grammars this map relied on');
    assert.equal(meta.astEngine.grammars.go, `${GRAMMAR_PINS.go.source}@${GRAMMAR_PINS.go.version}/abi${GRAMMAR_PINS.go.abi}/sha256:${GRAMMAR_PINS.go.sha256.slice(0, 12)}`);
    const engine = JSON.parse(readFileSync(cache, 'utf8')).engine;
    assert.match(engine, /\+ts@[0-9a-f]{12}$/, 'the cache namespace carries the grammar-set digest');
  } finally { cleanup(dir); }
});

test('every dispatch-tier language has a grammar pin, so file names live only in GRAMMAR_PINS', async () => {
  const { DISPATCH_KEYS, LANGS } = await import('../scripts/lib/languages.mjs');
  assert.ok(DISPATCH_KEYS.length >= 9, 'the dispatch tier still covers its languages');
  for (const key of DISPATCH_KEYS) assert.ok(GRAMMAR_PINS[key], `${key} has no GRAMMAR_PINS entry`);
  assert.ok(LANGS.every((l) => !('grammar' in l)), 'languages.mjs carries no second copy of grammar file names');
});
