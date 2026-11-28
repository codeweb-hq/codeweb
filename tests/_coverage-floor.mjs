#!/usr/bin/env node
// QA-27: hold the shipped modules' test coverage to a floor.
//
//   node tests/_coverage-floor.mjs <lcov.info> [--floors tests/coverage-floors.json] [--root <repo>]
//
// <lcov.info> comes from `node --test --experimental-test-coverage --test-reporter=lcov`, Node's
// built-in coverage (zero deps). Child processes inherit NODE_V8_COVERAGE, so the CLIs the tests
// spawn are measured too. "Shipped" is what `npm pack` ships: the code files under package.json
// `files`, minus its `!` negations. The floors file holds a shipped-total floor per metric and
// per-file floors for the modules where a dropped branch matters most. A shipped file that no test
// loaded fails outright: V8 omits it from lcov, so it would not lower any average.
// Exit 0 = every floor holds; exit 1 = a floor broke; exit 2 = usage or unreadable input.

import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const METRICS = ['lines', 'branches', 'functions'];
const CODE = /\.(mjs|cjs|js)$/;
const toPosix = (p) => p.split(sep).join('/').split('\\').join('/');

/** lcov text -> { 'repo/relative/path': { lines|branches|functions: { found, hit } } }. */
export function parseLcov(text, root) {
  const report = {};
  const keys = { LF: ['lines', 'found'], LH: ['lines', 'hit'], BRF: ['branches', 'found'], BRH: ['branches', 'hit'], FNF: ['functions', 'found'], FNH: ['functions', 'hit'] };
  let cur = null;
  for (const line of text.split(/\r?\n/)) {
    if (line.startsWith('SF:')) {
      cur = { lines: { found: 0, hit: 0 }, branches: { found: 0, hit: 0 }, functions: { found: 0, hit: 0 } };
      report[toPosix(relative(root, line.slice(3)))] = cur;
      continue;
    }
    const m = /^([A-Z]+):(\d+)$/.exec(line);
    if (m && cur && keys[m[1]]) cur[keys[m[1]][0]][keys[m[1]][1]] = Number(m[2]);
    if (line === 'end_of_record') cur = null;
  }
  return report;
}

const globRe = (pattern) => new RegExp(`^${pattern
  .replace(/[.+^${}()|[\]\\]/g, '\\$&')
  .replace(/\*\*\//g, '\u0000').replace(/\/\*\*$/, '\u0001').replace(/\*\*/g, '\u0002')
  .replace(/\*/g, '[^/]*').replace(/\?/g, '[^/]')
  .replace(/\u0000/g, '(?:.*/)?').replace(/\u0001/g, '/.*').replace(/\u0002/g, '.*')}$`);

/** The code files in `all` (repo-relative, `/`-separated) that package.json `files` ships. */
export function shippedFiles(pkgFiles, all) {
  const include = pkgFiles.filter((e) => !e.startsWith('!')).map((e) => e.replace(/\/+$/, ''));
  const exclude = pkgFiles.filter((e) => e.startsWith('!')).map((e) => globRe(e.slice(1).replace(/\/+$/, '')));
  const under = (f, e) => f === e || f.startsWith(`${e}/`);
  return all.filter((f) => CODE.test(f)
    && include.some((e) => under(f, e))
    && !exclude.some((re) => re.test(f) || f.split('/').some((_, i, parts) => re.test(parts.slice(0, i + 1).join('/')))))
    .sort();
}

const pct = ({ found, hit }) => (found ? (100 * hit) / found : 100);
const fmt = (n) => `${n.toFixed(2)}%`;

/** Shipped totals, per-file percentages and every floor breach, as plain strings. */
export function evaluate(report, shipped, floors) {
  const failures = [];
  const sums = Object.fromEntries(METRICS.map((m) => [m, { found: 0, hit: 0 }]));
  for (const f of shipped) {
    const row = report[f];
    if (!row) { failures.push(`${f}: no test loaded it, so it has no coverage at all`); continue; }
    for (const m of METRICS) { sums[m].found += row[m].found; sums[m].hit += row[m].hit; }
  }
  const total = Object.fromEntries(METRICS.map((m) => [m, pct(sums[m])]));
  for (const m of METRICS) {
    const floor = floors.total?.[m];
    if (floor != null && total[m] < floor) failures.push(`shipped total ${m} ${fmt(total[m])} < floor ${floor}%`);
  }
  const files = {};
  for (const [f, fileFloors] of Object.entries(floors.files || {})) {
    if (!shipped.includes(f)) { failures.push(`${f}: floored but not a shipped file (stale floor?)`); continue; }
    const row = report[f];
    if (!row) continue; // already reported as never loaded
    files[f] = Object.fromEntries(METRICS.map((m) => [m, pct(row[m])]));
    for (const [m, floor] of Object.entries(fileFloors)) {
      if (files[f][m] < floor) failures.push(`${f} ${m} ${fmt(files[f][m])} < floor ${floor}%`);
    }
  }
  return { total, files, sums, failures };
}

function listFiles(root, pkgFiles) {
  const out = [];
  for (const e of pkgFiles.filter((x) => !x.startsWith('!'))) {
    const abs = join(root, e);
    let st;
    try { st = statSync(abs); } catch { continue; }
    if (st.isFile()) { out.push(toPosix(e)); continue; }
    for (const rel of readdirSync(abs, { recursive: true })) {
      const p = toPosix(join(e, String(rel)));
      if (!p.split('/').includes('node_modules') && statSync(join(root, p)).isFile()) out.push(p);
    }
  }
  return out;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const take = (flag, dflt) => {
    const at = args.indexOf(flag);
    return at >= 0 ? args.splice(at, 2)[1] : dflt;
  };
  const here = fileURLToPath(import.meta.url);
  const root = resolve(take('--root', resolve(here, '../..')));
  const floorsPath = take('--floors', resolve(here, '../coverage-floors.json'));
  if (args.length !== 1 || !root || !floorsPath) {
    console.error('usage: _coverage-floor.mjs <lcov.info> [--floors <json>] [--root <repo>]');
    process.exit(2);
  }
  let report, floors, shipped;
  try {
    report = parseLcov(readFileSync(args[0], 'utf8'), root);
    floors = JSON.parse(readFileSync(floorsPath, 'utf8'));
    const pkgFiles = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).files;
    shipped = shippedFiles(pkgFiles, listFiles(root, pkgFiles));
  } catch (e) { console.error(`coverage floor: ${e.message}`); process.exit(2); }
  const r = evaluate(report, shipped, floors);
  const line = (label, v) => `${label.padEnd(44)} lines ${fmt(v.lines).padStart(7)}  branches ${fmt(v.branches).padStart(7)}  functions ${fmt(v.functions).padStart(7)}`;
  console.log(line(`shipped total (${shipped.length} files)`, r.total));
  for (const [f, v] of Object.entries(r.files)) console.log(line(f, v));
  const lowest = shipped.filter((f) => report[f]?.branches.found).sort((a, b) => pct(report[a].branches) - pct(report[b].branches)).slice(0, 10);
  console.log('lowest branch coverage among shipped files:');
  for (const f of lowest) console.log(`  ${fmt(pct(report[f].branches)).padStart(7)}  (${report[f].branches.hit}/${report[f].branches.found})  ${f}`);
  if (r.failures.length) {
    for (const f of r.failures) console.error(`::error::coverage floor: ${f}`);
    process.exit(1);
  }
  console.log('coverage floor: every floor holds');
}
