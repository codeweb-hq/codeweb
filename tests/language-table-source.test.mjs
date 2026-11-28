// T3.1 (T3.0 verifier notes): the language table (scripts/lib/languages.mjs) is the only place an
// extension maps to a per-language decision. These sites used to restate extension lists of their
// own; each now reads a table column.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { LANGS, TYPED_DISPATCH_KEYS, TEST_SUFFIX_EXTS, JSX_EXTS } from '../scripts/lib/languages.mjs';
import { isTestFile } from '../scripts/lib/graph-ops.mjs';
import { script } from './helpers.mjs';

test('table columns drive the typed-dispatch banner, test-file naming and the JSX review tier', () => {
  assert.deepEqual([...TYPED_DISPATCH_KEYS], LANGS.filter((l) => l.typedDispatch).map((l) => l.dispatchKey));
  assert.ok(!TYPED_DISPATCH_KEYS.includes('ruby') && !TYPED_DISPATCH_KEYS.includes('c'), 'ruby has no static types, C no receivers');
  assert.deepEqual([...JSX_EXTS], ['jsx', 'tsx']);
  for (const ext of TEST_SUFFIX_EXTS) assert.equal(isTestFile(`src/FooTest.${ext}`), true, ext);
  for (const f of ['src/FooTests.swift', 'src/FooSpec.kt', 'app/UserTest.php']) assert.equal(isTestFile(f), true, f);
  for (const f of ['src/FooTest.go', 'src/FooTest.rb', 'src/Contest.java']) assert.equal(isTestFile(f), false, f);
});

test('no restated extension lists remain at the sites the table replaced', () => {
  const src = (p) => readFileSync(script(p), 'utf8');
  for (const p of ['lib/extract-bind.mjs', 'lib/extract-cache.mjs']) assert.doesNotMatch(src(p), /endsWith\('\.py'\)/, `${p}: python gates read langOfPath`);
  assert.doesNotMatch(src('lib/graph-ops.mjs'), /java\|cs\|php\|swift\|kt/, 'isTestFile reads TEST_SUFFIX_EXTS');
  assert.doesNotMatch(src('deadcode.mjs'), /jsx\|tsx/, 'deadcode reads JSX_EXTS');
  assert.doesNotMatch(src('lib/extract-assemble.mjs'), /\['java', 'csharp'/, 'the banner reads TYPED_DISPATCH_KEYS');
  assert.doesNotMatch(src('extract-symbols.mjs'), /SRC_RE\.source/, 'SUPPORTED_EXTS is built from SRC_EXTS');
});
