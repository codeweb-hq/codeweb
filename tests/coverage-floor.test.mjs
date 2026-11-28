// QA-27: coverage of the shipped modules is measured in CI and held to a floor. The ci.yml
// `coverage` job runs the suite under Node's built-in --experimental-test-coverage (zero deps),
// writes lcov, and tests/_coverage-floor.mjs fails the job when the shipped total or a floored
// file (ci-gate, the plugin hooks, the MCP server) drops below tests/coverage-floors.json.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { PLUGIN_ROOT, TESTS_DIR, tmpDir, cleanup, writeTree, runNode } from './helpers.mjs';
import { parseLcov, shippedFiles, evaluate } from './_coverage-floor.mjs';

const CHECK = join(TESTS_DIR, '_coverage-floor.mjs');

const record = (path, { lf = 10, lh = 10, brf = 4, brh = 4, fnf = 2, fnh = 2 } = {}) =>
  `TN:\nSF:${path}\nFNF:${fnf}\nFNH:${fnh}\nBRF:${brf}\nBRH:${brh}\nLF:${lf}\nLH:${lh}\nend_of_record\n`;

test('coverage floor: lcov records parse to repo-relative per-file counts', () => {
  const root = '/work/repo';
  const lcov = record('/work/repo/scripts/a.mjs', { lf: 20, lh: 15, brf: 8, brh: 2, fnf: 4, fnh: 3 })
    + record('/work/repo/hooks/b.mjs');
  const report = parseLcov(lcov, root);
  assert.deepEqual(Object.keys(report).sort(), ['hooks/b.mjs', 'scripts/a.mjs']);
  assert.deepEqual(report['scripts/a.mjs'], {
    lines: { found: 20, hit: 15 }, branches: { found: 8, hit: 2 }, functions: { found: 4, hit: 3 },
  });
});

test('coverage floor: the shipped set follows package.json files, negations included, code only', () => {
  const files = ['bin', 'scripts', '!scripts/check', '!scripts/release.mjs', '!scripts/**/__pycache__/**', 'hooks', 'CHANGELOG.md'];
  const all = [
    'bin/codeweb.mjs', 'scripts/run.mjs', 'scripts/lib/x.mjs', 'scripts/release.mjs', 'scripts/check',
    'scripts/__pycache__/y.js', 'scripts/spec_lint.py', 'hooks/hooks.json', 'hooks/a.mjs',
    'tests/t.test.mjs', 'bench/all.mjs', 'CHANGELOG.md', 'scripts-extra/z.mjs',
  ];
  assert.deepEqual(shippedFiles(files, all), ['bin/codeweb.mjs', 'hooks/a.mjs', 'scripts/lib/x.mjs', 'scripts/run.mjs']);
});

test('coverage floor: totals and floored files above their floors pass', () => {
  const report = {
    'scripts/a.mjs': { lines: { found: 10, hit: 9 }, branches: { found: 10, hit: 9 }, functions: { found: 2, hit: 2 } },
    'hooks/b.mjs': { lines: { found: 10, hit: 10 }, branches: { found: 10, hit: 8 }, functions: { found: 2, hit: 1 } },
  };
  const r = evaluate(report, ['hooks/b.mjs', 'scripts/a.mjs'], {
    total: { lines: 90, branches: 85, functions: 75 },
    files: { 'hooks/b.mjs': { branches: 80 } },
  });
  assert.deepEqual(r.failures, []);
  assert.equal(r.total.lines, 95);
  assert.equal(r.total.branches, 85);
  assert.equal(r.total.functions, 75);
});

test('coverage floor: a total or per-file drop below its floor fails and names the metric', () => {
  const report = {
    'scripts/a.mjs': { lines: { found: 10, hit: 10 }, branches: { found: 10, hit: 5 }, functions: { found: 2, hit: 2 } },
    'scripts/ci-gate.mjs': { lines: { found: 10, hit: 10 }, branches: { found: 10, hit: 7 }, functions: { found: 2, hit: 2 } },
  };
  const r = evaluate(report, ['scripts/a.mjs', 'scripts/ci-gate.mjs'], {
    total: { branches: 70 },
    files: { 'scripts/ci-gate.mjs': { branches: 80 } },
  });
  assert.equal(r.failures.length, 2, r.failures.join('\n'));
  assert.match(r.failures[0], /shipped total branches 60\.00% < floor 70%/);
  assert.match(r.failures[1], /scripts\/ci-gate\.mjs branches 70\.00% < floor 80%/);
});

test('coverage floor: a shipped file no test loaded fails, and so does a floor for a file that is not shipped', () => {
  const report = {
    'scripts/a.mjs': { lines: { found: 10, hit: 10 }, branches: { found: 1, hit: 1 }, functions: { found: 1, hit: 1 } },
  };
  const r = evaluate(report, ['scripts/a.mjs', 'scripts/never.mjs'], {
    total: { lines: 50 },
    files: { 'scripts/gone.mjs': { branches: 50 } },
  });
  assert.ok(r.failures.some((f) => /scripts\/never\.mjs: no test loaded it/.test(f)), r.failures.join('\n'));
  assert.ok(r.failures.some((f) => /scripts\/gone\.mjs: floored but not a shipped file/.test(f)), r.failures.join('\n'));
});

test('coverage floor CLI: exit 0 with the table, exit 1 naming the breach, exit 2 on bad input', () => {
  const root = tmpDir('codeweb-covfloor-');
  try {
    writeTree(root, {
      'package.json': JSON.stringify({ files: ['scripts', '!scripts/dev.mjs'] }),
      'scripts/a.mjs': 'export const a = 1;\n',
      'scripts/dev.mjs': 'export const d = 1;\n',
      'tests/t.test.mjs': '',
      'floors-ok.json': JSON.stringify({ total: { branches: 50 }, files: { 'scripts/a.mjs': { branches: 50 } } }),
      'floors-high.json': JSON.stringify({ total: { branches: 90 }, files: {} }),
      'cov.lcov': record(join(root, 'scripts/a.mjs'), { brf: 4, brh: 3 }) + record(join(root, 'tests/t.test.mjs')),
    });
    const ok = runNode(CHECK, [join(root, 'cov.lcov'), '--root', root, '--floors', join(root, 'floors-ok.json')]);
    assert.equal(ok.status, 0, ok.stderr);
    assert.match(ok.stdout, /shipped total \(1 files\).*branches\s+75\.00%/);
    assert.match(ok.stdout, /scripts\/a\.mjs/);

    const high = runNode(CHECK, [join(root, 'cov.lcov'), '--root', root, '--floors', join(root, 'floors-high.json')]);
    assert.equal(high.status, 1);
    assert.match(high.stderr, /branches 75\.00% < floor 90%/);

    const missing = runNode(CHECK, [join(root, 'absent.lcov'), '--root', root, '--floors', join(root, 'floors-ok.json')]);
    assert.equal(missing.status, 2);
    assert.equal(runNode(CHECK, []).status, 2, 'no lcov argument is a usage error');
  } finally { cleanup(root); }
});

test('coverage floor: the committed floors hold the shipped total plus ci-gate, every plugin hook and the MCP server', () => {
  const floors = JSON.parse(readFileSync(join(TESTS_DIR, 'coverage-floors.json'), 'utf8'));
  for (const metric of ['lines', 'branches', 'functions']) {
    assert.ok(floors.total[metric] > 0, `a shipped-total ${metric} floor is set`);
  }
  for (const f of ['scripts/ci-gate.mjs', 'scripts/mcp-server.mjs', 'hooks/post-edit-diff.mjs', 'hooks/pre-edit-impact.mjs', 'hooks/session-brief.mjs']) {
    assert.ok(floors.files[f]?.branches > 0, `${f} has a branch floor`);
  }
  const pkg = JSON.parse(readFileSync(join(PLUGIN_ROOT, 'package.json'), 'utf8'));
  const shipped = new Set(shippedFiles(pkg.files, Object.keys(floors.files)));
  for (const f of Object.keys(floors.files)) assert.ok(shipped.has(f), `${f} is a shipped file`);
});
