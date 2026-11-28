// QA-07, CLI-32: the default suite runs in the PostToolUse hook, at pre-commit and in CI, usually
// on a busy machine. Every timing assertion in it flaked under load (and one failed main CI), so
// red stopped meaning "this change broke something". The default suite asserts outcomes and
// deterministic counts only: scaling is checked by counting operations, hangs by a child process
// with a kill timeout, and timing budgets live in bench/all.mjs (the CI bench job). This guard
// keeps a new elapsed-time measurement from sneaking back into tests/.

import './helpers.mjs'; // T1.6 R7: the suite's shared temp HOME (never the real ~/.codeweb)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join, relative, basename } from 'node:path';
import { fileURLToPath } from 'node:url';

const TESTS = fileURLToPath(new URL('.', import.meta.url));
const SELF = basename(fileURLToPath(import.meta.url));

// Every non-fixture module under tests/, helpers included: a clock read in a helper times the
// tests that call it just the same. tests/harness/ is operator-owned (ADR-0002) and holds no .mjs.
function testModules(dir) {
  const out = [];
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) { if (e.name !== 'fixtures' && e.name !== 'harness') out.push(...testModules(p)); }
    else if (e.name.endsWith('.mjs')) out.push(p);
  }
  return out;
}

// Blank comments and string/template text (keeping ${...} interpolations, which are code), so a
// clock read that is only mentioned in prose or in an expected-output string is not flagged.
// Regex literals are kept as code; a quote inside one can only hide code, never invent a finding.
function codeOnly(src, { keepStrings = false } = {}) {
  let out = '';
  const braces = []; // one entry per open ${ ... }: the brace depth inside it
  let i = 0;
  const n = src.length;
  const skipQuoted = (q) => { // i is just past the opening quote
    const start = i;
    while (i < n && src[i] !== q && src[i] !== '\n') i += src[i] === '\\' ? 2 : 1;
    out += q + (keepStrings ? src.slice(start, i) : '') + q; i++;
  };
  const template = () => { // i is just past a backtick or the } closing an interpolation
    while (i < n) {
      if (src[i] === '\\') { i += 2; continue; }
      if (src[i] === '`') { i++; out += '`'; return; }
      if (src[i] === '$' && src[i + 1] === '{') { i += 2; out += '${'; braces.push(0); return; }
      i++;
    }
  };
  while (i < n) {
    const c = src[i], d = src[i + 1];
    if (c === '/' && d === '/') { while (i < n && src[i] !== '\n') i++; continue; }
    if (c === '/' && d === '*') { const e = src.indexOf('*/', i + 2); i = e < 0 ? n : e + 2; out += ' '; continue; }
    if (c === "'" || c === '"') { i++; skipQuoted(c); continue; }
    if (c === '`') { i++; out += '`'; template(); continue; }
    if (braces.length && c === '{') braces[braces.length - 1]++;
    if (braces.length && c === '}') {
      if (braces[braces.length - 1] === 0) { braces.pop(); i++; out += '}'; template(); continue; }
      braces[braces.length - 1]--;
    }
    out += c; i++;
  }
  return out;
}

const ID = '[A-Za-z_$][\\w$]*';
const CLOCK_EXPR = String.raw`(?:Date\.now\(\)|new\s+Date\(\s*\)|performance\.now\(\))`;

// Each finding reads a clock in order to measure an interval. Timestamps (an mtime in the future,
// a map "30 days old") are fine: they set up state, they do not time the code under test. So a
// clock subtraction is flagged only when the other side is not a plain number.
function clockReads(src) {
  const code = codeOnly(src);
  const found = [];
  const flag = (re, what) => { if (re.test(code)) found.push(what); };
  flag(/\bperformance\s*\.\s*(?:now|mark|measure|timeOrigin|timerify|eventLoopUtilization)\b/, 'performance clock');
  // Module specifiers are strings, so this one check reads the comment-free source with strings kept.
  if (/(?:\bfrom|\bimport|\brequire\s*\()\s*\(?\s*['"](?:node:)?perf_hooks['"]/.test(codeOnly(src, { keepStrings: true }))) found.push('perf_hooks import');
  flag(/=\s*(?:globalThis\.)?performance\s*[;,)\n]|\{[^}]*\}\s*=\s*(?:globalThis\.)?performance\b/, 'performance aliased');
  flag(/\bprocess\s*\.\s*hrtime\b/, 'process.hrtime');
  flag(/\bconsole\s*\.\s*time(?:End|Log)?\s*\(/, 'console.time');
  // A clock expression on either side of a minus, against anything but a number literal.
  flag(new RegExp(`${CLOCK_EXPR}\\s*-\\s*(?![\\d.\\s])|[\\w$)\\]]\\s*-\\s*${CLOCK_EXPR}`), 'clock subtraction (elapsed time)');
  // A variable that holds a clock reading, subtracted (t1 - t0, Date.parse(x) - start).
  const clockVars = [...code.matchAll(new RegExp(`\\b(${ID})\\s*=\\s*\\+?\\s*${CLOCK_EXPR}`, 'g'))].map((m) => m[1]);
  for (const v of new Set(clockVars)) {
    if (new RegExp(`\\b${v.replace(/\$/g, '\\$')}\\s*-\\s*(?![\\d.\\s])|[\\w$)\\]]\\s*-\\s*${v.replace(/\$/g, '\\$')}\\b`).test(code)) {
      found.push(`stored clock reading "${v}" subtracted (elapsed time)`);
    }
  }
  return found;
}

test('the detector flags interval measurements and leaves timestamps alone', () => {
  const flagged = {
    'stored clock reads subtracted': 'const t0 = Date.now(); work(); const t1 = Date.now(); assert.ok(t1 - t0 < 50);',
    'new Date() minus a start': 'const t0 = Date.now(); work(); assert.ok(new Date() - t0 < 50);',
    'a stored new Date() subtracted': 'const start = new Date(); work(); const ms = Date.parse(x) - start;',
    'aliased perf_hooks import': "import { performance as perf } from 'node:perf_hooks'; const a = perf.now();",
    'default perf_hooks import': "import hooks from 'perf_hooks'; const a = hooks.performance.now();",
    'global performance aliased': 'const clock = performance; const a = clock.now();',
    'console.time / timeEnd': "console.time('x'); work(); console.timeEnd('x');",
    'performance.now inside a template interpolation': 'assert.ok(ok, `took ${performance.now() - t0} ms`);',
    'process.hrtime.bigint': 'const t = process.hrtime.bigint();',
  };
  for (const [name, src] of Object.entries(flagged)) {
    assert.notDeepEqual(clockReads(src), [], `should flag: ${name}`);
  }
  const allowed = {
    'a future mtime': "utimesSync(f, new Date(), new Date(Date.now() + 10000));",
    'a map that is 30 days old': 'g.meta.generatedAt = new Date(Date.now() - 30 * 86400000).toISOString();',
    'a clock read mentioned in a line comment': '// the old test did Date.now() - t0 < 750\nassert.ok(true);',
    'a clock read mentioned in a block comment': '/* const t = performance.now(); */ assert.ok(true);',
    'a clock read inside a string': "assert.match(src, /x/, 'no performance.now() - t0 here');",
    'a local variable named performance': "const performance = bench('performance.json'); hyp(performance, 'H17');",
    'ordinary arithmetic': 'const last = items.length - 1; const gap = end - start;',
  };
  for (const [name, src] of Object.entries(allowed)) {
    assert.deepEqual(clockReads(src), [], `should not flag: ${name}`);
  }
});

test('the default suite measures no elapsed time', () => {
  const offenders = [];
  for (const file of testModules(TESTS)) {
    if (basename(file) === SELF) continue;
    for (const what of clockReads(readFileSync(file, 'utf8'))) offenders.push(`${relative(TESTS, file)}: ${what}`);
  }
  assert.deepEqual(offenders, [], `replace these timing checks with a deterministic count, a child-process hang guard, or a bench/all.mjs budget:\n  ${offenders.join('\n  ')}`);
});
