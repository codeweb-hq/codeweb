#!/usr/bin/env node
// Real-repo smoke over the pinned corpus (QA-01): the CI job that runs the shipped pipeline on real
// code. Every product test uses synthetic fixtures small enough to extract completely; this is the
// check that notices when real repos stop reaching a clean verdict.
//
//   bash bench/corpus/clone-corpus.sh          # clone/verify every repo at its manifest SHA
//   node bench/corpus-smoke.mjs                # assert, print a markdown table
//   node bench/corpus-smoke.mjs --write-budgets  # re-measure and rewrite bench/corpus-budgets.json
//                                                  (records gate exits, never enforces them)
//
// Per repo, in order:
//   1. pin      the checkout is at its manifest SHA and clean (setup error, exit 2, if not)
//   2. extract  scripts/run.mjs completes and writes a graph with nodes
//   3. budget   meta.analysis.diagnosticCount (exact) and the per-code counts in the stored
//               diagnostic sample stay within bench/corpus-budgets.json; a code missing from the
//               budget fails. The graph stores at most 20 sample diagnostics (DIAGNOSTIC_CAP), so
//               the per-code numbers cover that sample, not every diagnostic; the total is exact.
//   4. diff     `diff.mjs g.json g.json` — an unchanged graph against itself — exits 0
//   5. gate     `ci-gate.mjs --base HEAD` on the unchanged checkout (a no-op change) exits 0
// Steps 1-3 always fail the run. Steps 4-5 fail it only when CORPUS_EXPECT_GATE_PASS=1 (the
// default). With CORPUS_EXPECT_GATE_PASS=0 their exit codes are recorded in the table and the job
// summary without failing; CI runs that way until the gate is fixed (T2.3), then flips to 1.
//
// Exit 0 = every enforced assertion held; 1 = at least one failed; 2 = setup or usage error.
// The table also goes to $GITHUB_STEP_SUMMARY when that is set. Read-only over the corpus.

import { spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from '../scripts/lib/cli.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '..');
const SCRIPTS = join(ROOT, 'scripts');
const USAGE = 'usage: corpus-smoke.mjs [--repos a,b] [--write-budgets] [--corpus-dir <dir>] [--manifest <file>] [--budgets <file>]\n  env CORPUS_EXPECT_GATE_PASS=1 (default) fails on a non-zero self-diff or no-op gate exit; 0 records them only';

/** Budget violations for one repo's measured diagnostics (empty = within budget). */
export function checkBudget(measured, budget) {
  if (!budget) return ['no budget committed for this repo (run with --write-budgets)'];
  const out = [];
  if (measured.diagnosticCount > budget.diagnosticCount) out.push(`${measured.diagnosticCount} diagnostics > budget ${budget.diagnosticCount}`);
  for (const [code, n] of Object.entries(measured.sampleByCode)) {
    const cap = budget.sampleByCode?.[code];
    if (cap === undefined) out.push(`${code} (${n} in sample) not in budget`);
    else if (n > cap) out.push(`${code} ${n} > budget ${cap} (in sample)`);
  }
  return out;
}

/** Whether self-diff and no-op gate exits are enforced. --write-budgets is a measurement run: it
 *  records gate exits instead of enforcing them. Unset means enforce. */
export function expectGatePassFrom(env, writeBudgets) {
  return (env.CORPUS_EXPECT_GATE_PASS ?? '1') !== '0' && !writeBudgets;
}

/** One repo's verdict. Setup errors and problems (extraction, budget, pin) always fail; recorded
 *  self-diff/gate exits fail only when gate pass is expected, otherwise they are 'recorded'. */
export function rowResult(row, expectGatePass) {
  if (row.setup || row.problems.length) return 'FAIL';
  if (row.recorded.length) return expectGatePass ? 'FAIL' : 'recorded';
  return 'pass';
}

const sampleByCode = (diagnostics = []) => {
  const counts = {};
  for (const d of diagnostics) counts[d.code] = (counts[d.code] || 0) + 1;
  return Object.fromEntries(Object.keys(counts).sort().map((k) => [k, counts[k]]));
};

const git = (dir, ...args) => spawnSync('git', ['-C', dir, ...args], { encoding: 'utf8' });

function smokeRepo(entry, dir, budget, ws) {
  const row = { repo: entry.name, sha: entry.sha.slice(0, 7), problems: [], recorded: [] };
  if (!existsSync(join(dir, '.git'))) { row.setup = `${dir} missing (run bash bench/corpus/clone-corpus.sh)`; return row; }
  const head = git(dir, 'rev-parse', 'HEAD').stdout.trim();
  if (head !== entry.sha) { row.setup = `${entry.name} is at ${head.slice(0, 7) || '?'}, not at its pinned ${entry.sha.slice(0, 7)}`; return row; }
  if (git(dir, 'status', '--porcelain').stdout.trim()) { row.setup = `${entry.name} checkout is dirty`; return row; }

  const out = join(ws, entry.name);
  const run = spawnSync(process.execPath, [join(SCRIPTS, 'run.mjs'), dir, '--target', entry.name, '--out-dir', out], { encoding: 'utf8', maxBuffer: 1 << 28 });
  const graphPath = join(out, 'graph.json');
  let graph = null, fragment = null;
  try { graph = JSON.parse(readFileSync(graphPath, 'utf8')); fragment = JSON.parse(readFileSync(join(out, 'fragment.json'), 'utf8')); } catch { /* reported below */ }
  if (run.status !== 0 || !graph?.nodes?.length) {
    row.extract = `exit ${run.status}`;
    row.problems.push(`extraction failed (exit ${run.status}): ${(run.stderr || '').trim().split('\n').slice(-3).join(' / ')}`);
    return row;
  }
  row.extract = 'ok';
  row.nodes = graph.nodes.length;
  const analysis = graph.meta?.analysis || {};
  row.status = analysis.status || 'no-known-incompleteness';
  row.measured = {
    sha: entry.sha,
    engine: `${fragment?.meta?.engine || '?'}${/^tree-sitter/.test(fragment?.meta?.complexityEngine || '') ? '+tree-sitter' : ''}`,
    diagnosticCount: analysis.diagnosticCount ?? (analysis.diagnostics || []).length,
    sampleByCode: sampleByCode(analysis.diagnostics),
  };
  if (budget && budget.sha !== entry.sha) row.problems.push(`budget was measured at ${String(budget.sha).slice(0, 7)}, the pin is ${entry.sha.slice(0, 7)} (re-measure with --write-budgets)`);
  else if (budget && budget.engine !== row.measured.engine) row.problems.push(`budget was measured with engine ${budget.engine}, this run used ${row.measured.engine}`);
  else row.problems.push(...checkBudget(row.measured, budget));

  const diff = spawnSync(process.execPath, [join(SCRIPTS, 'diff.mjs'), graphPath, graphPath, '--json'], { encoding: 'utf8', maxBuffer: 1 << 28 });
  row.diff = diff.status;
  const gate = spawnSync(process.execPath, [join(SCRIPTS, 'ci-gate.mjs'), '--base', 'HEAD', '--repo', dir, '--target', '.'], { encoding: 'utf8', maxBuffer: 1 << 28 });
  row.gate = gate.status;
  if (diff.status !== 0) row.recorded.push(`self-diff exit ${diff.status}`);
  if (gate.status !== 0) row.recorded.push(`no-op ci-gate exit ${gate.status}`);
  if (git(dir, 'status', '--porcelain').stdout.trim()) row.problems.push('the run modified the corpus checkout');
  return row;
}

const cell = (v) => (v === undefined || v === null ? '—' : String(v));

function table(rows, expectGatePass) {
  const lines = [
    `### corpus-smoke (CORPUS_EXPECT_GATE_PASS=${expectGatePass ? 1 : 0})`, '',
    '| repo | sha | extract | analysis | diagnostics (budget) | sample by code | self-diff exit | no-op gate exit | result |',
    '|---|---|---|---|---|---|---|---|---|',
  ];
  for (const r of rows) {
    const diag = r.measured ? `${r.measured.diagnosticCount} (${cell(r.budget?.diagnosticCount)})` : '—';
    const codes = r.measured ? Object.entries(r.measured.sampleByCode).map(([c, n]) => `${c} ${n}`).join(', ') || 'none' : '—';
    lines.push(`| ${r.repo} | ${r.sha} | ${cell(r.setup ? 'setup error' : r.extract)} | ${cell(r.status)} | ${diag} | ${codes} | ${cell(r.diff)} | ${cell(r.gate)} | ${r.result} |`);
  }
  const notes = rows.flatMap((r) => [
    ...(r.setup ? [`- ${r.repo}: ${r.setup}`] : []),
    ...r.problems.map((p) => `- ${r.repo}: ${p}`),
    ...r.recorded.map((p) => `- ${r.repo}: ${p}${expectGatePass ? '' : ' (recorded, not enforced)'}`),
  ]);
  return [...lines, ...(notes.length ? ['', ...notes] : []), ''].join('\n');
}

function main() {
  const { opts, pos } = parseArgs(process.argv.slice(2), {
    usage: USAGE,
    flags: {
      repos: { type: 'string', default: null },
      'write-budgets': { type: 'bool', default: false },
      'corpus-dir': { type: 'string', default: join(HERE, 'corpus') },
      manifest: { type: 'string', default: join(HERE, 'corpus.manifest.json') },
      budgets: { type: 'string', default: join(HERE, 'corpus-budgets.json') },
    },
  });
  if (pos.length) { console.error(USAGE); process.exit(2); }
  const expectGatePass = expectGatePassFrom(process.env, opts['write-budgets']);
  let manifest, budgets = { repos: {} };
  try { manifest = JSON.parse(readFileSync(opts.manifest, 'utf8')); } catch (e) { console.error(`corpus-smoke: cannot read manifest: ${e.message}`); process.exit(2); }
  if (existsSync(opts.budgets)) {
    try { budgets = JSON.parse(readFileSync(opts.budgets, 'utf8')); } catch (e) { console.error(`corpus-smoke: cannot read budgets: ${e.message}`); process.exit(2); }
  }
  const only = opts.repos ? new Set(opts.repos.split(',')) : null;
  const entries = manifest.filter((e) => !only || only.has(e.name));
  if (!entries.length) { console.error('corpus-smoke: no repos selected'); process.exit(2); }

  const ws = mkdtempSync(join(tmpdir(), 'codeweb-corpus-smoke-'));
  const rows = [];
  try {
    for (const entry of entries) {
      const row = smokeRepo(entry, join(opts['corpus-dir'], entry.name), budgets.repos?.[entry.name], ws);
      row.budget = budgets.repos?.[entry.name];
      if (opts['write-budgets'] && row.measured) {
        row.problems = row.problems.filter((p) => !/budget/.test(p));
        row.budget = row.measured;
      }
      row.result = rowResult(row, expectGatePass);
      rows.push(row);
    }
  } finally { rmSync(ws, { recursive: true, force: true }); }

  if (opts['write-budgets'] && !rows.some((r) => r.setup)) {
    const next = { ...budgets, repos: { ...budgets.repos } };
    for (const r of rows) if (r.measured) next.repos[r.repo] = r.measured;
    writeFileSync(opts.budgets, `${JSON.stringify(next, null, 2)}\n`);
    console.error(`corpus-smoke: budgets written -> ${opts.budgets}`);
  }
  const md = table(rows, expectGatePass);
  process.stdout.write(md);
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, md);
  if (rows.some((r) => r.setup)) process.exit(2);
  process.exit(rows.some((r) => r.result === 'FAIL') ? 1 : 0);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
