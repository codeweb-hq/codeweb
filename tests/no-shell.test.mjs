// SEC-05 / SEC-20 / SEC-23: source-level guards for how codeweb starts child processes, over
// everything that ships code: scripts/, bin/ and hooks/.
//  1. No shell anywhere: no `shell: true`, no `execSync(`. A shell re-parses its
//     command line, so any repo-derived path in it can run commands (SEC-05 was `open "<path>"`).
//  2. git and ctags are spawned only by scripts/lib/external-tools.mjs, which disables the
//     repository's own config for them (fsmonitor, hooks, filter drivers, .ctags.d).
// Each allowlist entry names a maintainer-only file (excluded from the npm package by
// package.json `files`) and why it may differ. Stale entries fail, so the lists cannot rot.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { SCRIPTS, PLUGIN_ROOT } from './helpers.mjs';

const ROOTS = [SCRIPTS, join(PLUGIN_ROOT, 'bin'), join(PLUGIN_ROOT, 'hooks')];

const SHELL_ALLOW = {
  // none: no shipped file needs a shell.
};

const TOOL_ALLOW = {
  'scripts/refresh-demo.mjs': 'maintainer-only screenshot refresher; runs git only in the maintainer\'s own demo source checkout',
};

const files = [];
function walk(dir) {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (name === 'node_modules' || name === '__pycache__') continue;
    if (statSync(p).isDirectory()) walk(p);
    else files.push(p);
  }
}
for (const r of ROOTS) walk(r);

const text = (p) => {
  const buf = readFileSync(p);
  return buf.includes(0) ? null : buf.toString('utf8'); // skip binaries (grammar .wasm)
};
const rel = (p) => relative(PLUGIN_ROOT, p).split('\\').join('/');

function offenders(re, allow) {
  const hits = [];
  for (const f of files) {
    const t = text(f);
    if (t == null || allow[rel(f)]) continue;
    t.split('\n').forEach((line, i) => { if (re.test(line)) hits.push(`${rel(f)}:${i + 1}: ${line.trim()}`); });
  }
  return hits;
}

function staleEntries(re, allow) {
  return Object.keys(allow).filter((f) => {
    try { return !re.test(readFileSync(join(PLUGIN_ROOT, f), 'utf8')); } catch { return true; }
  });
}

const SHELL_RE = /shell\s*:\s*true|\bexecSync\s*\(/;
const TOOL_RE = /\b(?:spawn|spawnSync|execFile|execFileSync|exec|execSync|tryExec|toolExists)\s*\(\s*['"`](?:git|ctags)['"`]/;

test('no file under scripts/, bin/ or hooks/ starts a shell (shell: true or execSync)', () => {
  assert.deepEqual(offenders(SHELL_RE, SHELL_ALLOW), []);
  assert.deepEqual(staleEntries(SHELL_RE, SHELL_ALLOW), [], 'allowlisted file no longer needs its entry');
});

test('git and ctags are spawned only through lib/external-tools.mjs', () => {
  const allow = { ...TOOL_ALLOW, 'scripts/lib/external-tools.mjs': 'the one place that spawns them' };
  assert.deepEqual(offenders(TOOL_RE, allow), []);
  assert.deepEqual(staleEntries(TOOL_RE, TOOL_ALLOW), [], 'allowlisted file no longer needs its entry');
});

test('the scan actually covers scripts/, bin/ and hooks/ (guards against a vacuous pass)', () => {
  assert.ok(files.some((f) => rel(f) === 'bin/codeweb.mjs'));
  assert.ok(files.some((f) => rel(f) === 'hooks/session-brief.mjs'));
  assert.ok(files.some((f) => rel(f) === 'scripts/build-report.mjs'));
  assert.ok(files.some((f) => rel(f) === 'scripts/lib/churn.mjs'));
});
