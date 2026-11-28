// QA-21: tests resolve repo paths from their own file (PLUGIN_ROOT, new URL(..., import.meta.url)),
// never from process.cwd(). Run from another directory (an IDE runner, a monorepo tool,
// `cd /tmp && node --test <repo>/tests/**/*.test.mjs`) and a cwd-relative path points at the
// wrong tree: 30 tests failed that way. This lint catches the two shapes that caused it, and it is
// the only guard CI runs: every ci.yml test step runs from the checkout. The behavioral check is
// local: `cd /tmp && node --test "<repo>/tests/**/*.test.mjs"` must pass.
//
// A line that uses the process cwd on purpose (an in-process call whose subject IS cwd
// resolution, or text inside a stub script) carries a `cwd-ok` comment saying why.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { TESTS_DIR, PLUGIN_ROOT } from './helpers.mjs';

const SELF = 'cwd-independence.test.mjs';
const SHAPES = [
  // resolve('scripts', f) / resolve('bin/codeweb.mjs') / resolve(process.env.X || '.'): relative to cwd
  { re: /(?<![.\w])resolve\(\s*(['"`])(?![/\\])/, why: "resolve() of a relative literal resolves against the process cwd; use join(PLUGIN_ROOT, ...)" },
  { re: /(?<![.\w])resolve\([^)]*\|\|\s*(['"`])\.{1,2}\1\s*\)/, why: "resolve(x || '.') falls back to the process cwd; fall back to PLUGIN_ROOT" },
  { re: /process\.execPath,\s*\[\s*(['"`])(?![/\\])[^'"`]+\.m?js\1/, why: 'a relative script path given to node runs from the child cwd; use join(PLUGIN_ROOT, ...)' },
  { re: /\bprocess\.cwd\(\)/, why: 'process.cwd() is wherever the runner started; use PLUGIN_ROOT or a fixture dir' },
];

function testSources(dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = join(dir, e.name);
    if (e.isDirectory()) return e.name === 'fixtures' || e.name === 'harness' ? [] : testSources(p);
    return /\.mjs$/.test(e.name) && e.name !== SELF ? [p] : [];
  });
}

test('QA-21: no test resolves a repo path against the process cwd', () => {
  const hits = [];
  for (const file of testSources(TESTS_DIR)) {
    readFileSync(file, 'utf8').split('\n').forEach((line, i) => {
      if (/cwd-ok\b/.test(line)) return;
      for (const { re, why } of SHAPES) {
        if (re.test(line)) hits.push(`${relative(PLUGIN_ROOT, file)}:${i + 1}: ${why}\n    ${line.trim()}`);
      }
    });
  }
  assert.deepEqual(hits, [], `cwd-relative paths in tests:\n${hits.join('\n')}`);
});

test('QA-21: the lint recognises each shape it exists to catch', () => {
  const caught = (line) => SHAPES.some(({ re }) => re.test(line));
  assert.ok(caught("const script = (f) => resolve('scripts', f);"));
  assert.ok(caught("const bin = resolve('bin/codeweb.mjs');"));
  assert.ok(caught("const pkg = resolve(process.env.CODEWEB_TEST_PACKAGE || '.');"));
  assert.ok(caught('const r = run([\'--help\'], process.cwd());'));
  assert.ok(caught("spawnSync(process.execPath, ['scripts/refresh-demo.mjs', '--help'], { encoding: 'utf8' });"));
  assert.ok(!caught("const bin = join(PLUGIN_ROOT, 'bin', 'codeweb.mjs');"));
  assert.ok(!caught("const root = resolve(TESTS_DIR, '..');"));
  assert.ok(!caught("const p = resolve('/abs/path');"));
  assert.ok(!caught("const ts = createRequire(here).resolve('typescript');"), 'a module specifier is not a path');
});
