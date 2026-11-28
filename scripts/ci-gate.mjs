#!/usr/bin/env node
// codeweb CI gate — fail a PR when an edit makes the structure worse.
//
//   node scripts/ci-gate.mjs --base <ref> [--repo <path>] [--target <subdir>] [--md <file>]
//
// Builds the BEFORE graph from a base ref (materialized in an ephemeral git worktree) and the AFTER
// graph from the current working tree, then runs the diff regression gate. Exit 1 (listing the
// regressions) when an edit introduces a new dependency cycle, a new duplication finding, or makes
// an existing symbol lose all its callers; exit 0 otherwise; exit 2 on usage/IO error, or when the
// analysis is inconclusive for this change (AC-41: a diagnostic new in the head, in a changed file,
// or in a changed symbol's mapped callers/callees; pre-existing limits elsewhere only warn unless
// --on-incomplete fail). Read-only
// over the repo — the base worktree is removed afterwards. Reuses the canonical run.mjs pipeline and
// the diff.mjs gate verbatim, so the gate's verdict matches `diff` exactly.
//
// --md writes the structural review as a PR-comment-ready markdown digest (lib/gate-md.mjs) —
// best-effort: a digest failure never changes the gate's verdict.

import { mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname, resolve, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { gateComment } from './lib/gate-md.mjs';
import { spawnGit, addWorktree } from './lib/external-tools.mjs';
import { die, parseArgs } from './lib/cli.mjs';
import { safeWritePath } from './lib/trust.mjs'; // SEC-06: the history append never follows a link

const HERE = dirname(fileURLToPath(import.meta.url));
const USAGE = 'usage: ci-gate.mjs --base <ref> [--repo <path>] [--target <subdir>] [--md <file>] [--history <file>] [--report-only] [--on-incomplete warn|fail]\n  --report-only    report completed regressions (and pre-existing-limit-only inconclusive results) without blocking; setup errors still fail\n  --on-incomplete  warn (default): diagnostics outside the change are reported, not blocking; fail: they block too.\n                   Also read from CODEWEB_ON_INCOMPLETE; the flag wins\n  --history <file>  append this run\'s AFTER metrics to a JSONL ledger (persist it via actions/cache)\n                    and render the cross-PR trend line in the --md comment';

// finding 24: THE flag loop (lib/cli.mjs parseArgs) — unknown flags were silently ignored here,
// and this was one of the CLIs answering no --help; one policy now.
const { opts, pos } = parseArgs(process.argv.slice(2), {
  usage: USAGE,
  flags: {
    base: { type: 'string', default: null },
    'report-only': { type: 'bool', default: false },
    repo: { type: 'string', default: '.' },
    target: { type: 'string', default: '.' },
    md: { type: 'string', default: null },
    history: { type: 'string', default: null }, // RETENTION R7: the gate finally accrues something
    'on-incomplete': { type: 'string', default: null },
  },
});
if (!opts.base || pos.length) die(USAGE, 2);
// AC-41 / OPS-01: pre-existing analysis limits warn by default; `fail` restores whole-snapshot strictness.
const onIncomplete = opts['on-incomplete'] ?? (process.env.CODEWEB_ON_INCOMPLETE || 'warn');
if (!['warn', 'fail'].includes(onIncomplete)) die(`--on-incomplete / CODEWEB_ON_INCOMPLETE must be warn or fail (got "${onIncomplete}")\n${USAGE}`, 2);

const repo = resolve(opts.repo);
const node = process.execPath;
const buildGraph = (srcDir, label, ws) => {
  // ERRORS.md #3: stdio:'ignore' reduced every pipeline failure to "gate error: Command failed:
  // <argv>" — the child's own diagnosis (wrong root, no source, node version) never surfaced.
  // Capture and forward the stderr tail; a build failure is a SETUP error (exit 2), never a verdict.
  const r = spawnSync(node, [join(HERE, 'run.mjs'), srcDir, '--target', label, '--out-dir', ws], { encoding: 'utf8', maxBuffer: 1 << 26 });
  if (r.status !== 0) {
    const tail = (r.stderr || '').trim().split('\n').slice(-8).join('\n');
    throw new Error(`graph build failed for "${label}" (exit ${r.status}):\n${tail || '(no stderr captured)'}`);
  }
  return join(ws, 'graph.json');
};

const base = mkdtempSync(join(tmpdir(), 'codeweb-gate-'));
const afterWs = join(base, 'after'), beforeWs = join(base, 'before'), wt = join(base, 'wt');
let code = 0;
let completedRegression = false;
let preExistingOnly = false; // inconclusive only because on-incomplete=fail blocked pre-existing limits
try {
  // A working-tree graph is only eligible for HEAD links when the checkout is
  // clean before and after analysis and HEAD has not moved in between.
  const headBefore = spawnGit(['-C', repo, 'rev-parse', 'HEAD'], { encoding: 'utf8' });
  const cleanBefore = spawnGit(['-C', repo, 'status', '--porcelain', '--untracked-files=all', '--ignore-submodules=dirty'], { encoding: 'utf8' });
  // AFTER = the current working tree (what the PR proposes to merge)
  const afterGraph = buildGraph(join(repo, opts.target), 'after', afterWs);
  // BEFORE = the base ref, materialized read-only in an ephemeral worktree
  const r = addWorktree(repo, wt, opts.base);
  if (r.status !== 0) {
    // throw (NOT process.exit) so the finally block still removes the worktree + temp dir — a bare
    // process.exit() runs synchronously and skips finally, leaking the scratch dir on every failure.
    throw new Error(`cannot create base worktree for "${opts.base}" (need full history — actions/checkout with fetch-depth: 0): ${r.stderr}`);
  }
  const beforeGraph = buildGraph(join(wt, opts.target), 'before', beforeWs);
  // A process exit alone cannot distinguish a finding from an uncaught Node exception.
  // Accept a verdict only after one completed JSON response matches the diff contract.
  const d = spawnSync(node, [join(HERE, 'diff.mjs'), beforeGraph, afterGraph, '--json', '--on-incomplete', onIncomplete], { encoding: 'utf8', maxBuffer: 1 << 26 });
  if (d.stderr) process.stderr.write(d.stderr);
  if (d.error || d.signal || ![0, 1, 2].includes(d.status)) {
    throw new Error(`diff analysis did not complete (exit ${d.status}${d.signal ? `, signal ${d.signal}` : ''})`);
  }
  let payload;
  try { payload = JSON.parse(d.stdout); } catch { throw new Error('diff analysis returned no valid JSON verdict'); }
  const inconclusive = d.status === 2 && payload?.status === 'inconclusive'
    && payload?.ok === false && payload.verdict?.status === 'inconclusive'
    && payload.analysis?.completeness?.status === 'incomplete'
    && payload.analysis.completeness.diagnosticCount > 0
    && Array.isArray(payload.analysis.completeness.diagnostics);
  const valid = typeof payload?.ok === 'boolean'
    && Array.isArray(payload.regressions) && payload.regressions.every(r => typeof r === 'string')
    && (inconclusive || (payload.ok === (payload.regressions.length === 0) && d.status === (payload.ok ? 0 : 1)))
    && payload.verdict?.ok === payload.ok && payload.verdict?.check === 'orphan-gate' && payload.verdict?.scope === 'full'
    && ['newCycles', 'lostCallers', 'newDuplications'].every(key => Array.isArray(payload.verdict?.checks?.[key]))
    && ['nodes', 'cycles', 'overlaps', 'orphans'].every(key => Array.isArray(payload[key]?.added) && Array.isArray(payload[key]?.removed))
    && Array.isArray(payload.nodes?.renamed) && Number.isFinite(payload.edges?.added) && Number.isFinite(payload.edges?.removed)
    && Number.isFinite(payload.crossDomainEdges?.delta);
  if (!valid) throw new Error('diff analysis returned an incomplete or inconsistent verdict');
  code = d.status;
  completedRegression = code === 1;
  preExistingOnly = inconclusive && payload.analysis.completeness.cause === 'pre-existing';
  // RETENTION R7: the gate ledger — every run computes exactly the metrics trend.mjs charts, and
  // used to discard them with RUNNER_TEMP. With --history (an actions/cache-persisted JSONL),
  // each run appends the AFTER graph's row and the comment gains a cross-PR trajectory line.
  // Best-effort: a ledger failure never changes the verdict.
  let history = null;
  if (opts.history) {
    try {
      const { metricsRow } = await import('./lib/history.mjs');
      const row = { ...metricsRow(JSON.parse(readFileSync(afterGraph, 'utf8'))), at: new Date().toISOString() };
      // SEC-06: the Action keeps this ledger inside the PR checkout, so a PR can commit it as a
      // symlink (or the file can be a hard link). safeWrite refuses both before anything is written.
      safeWritePath(resolve(opts.history), JSON.stringify(row) + '\n', { append: true });
      history = readFileSync(resolve(opts.history), 'utf8').split('\n').filter((l) => l.trim())
        .flatMap((l) => { try { return [JSON.parse(l)]; } catch { return []; } }).slice(-5);
    } catch (e) { console.error(`[codeweb] gate history not recorded: ${(e && e.message) || e}`); }
  }
  // The terminal and PR comment render the same validated, completed result.
      const head = spawnGit(['-C', repo, 'rev-parse', 'HEAD'], { encoding: 'utf8' });
      const cleanAfter = spawnGit(['-C', repo, 'status', '--porcelain', '--untracked-files=all', '--ignore-submodules=dirty'], { encoding: 'utf8' });
      const linkedRef = headBefore.status === 0 && head.status === 0 &&
        headBefore.stdout.trim() === head.stdout.trim() &&
        cleanBefore.status === 0 && cleanAfter.status === 0 &&
        !cleanBefore.stdout.trim() && !cleanAfter.stdout.trim() ? head.stdout.trim() : null;
      const repositoryUrl = process.env.GITHUB_REPOSITORY
        ? `${process.env.GITHUB_SERVER_URL || 'https://github.com'}/${process.env.GITHUB_REPOSITORY}` : null;
      const source = {
        repositoryUrl, ref: linkedRef, commit: process.env.CODEWEB_HEAD_SHA, // T1.7: PR head, named in the comment
        target: relative(repo, resolve(repo, opts.target)).split('\\').join('/'),
      };
  // CHARTER R5: the upgrade line rides a pass only — never a regression or an inconclusive run.
  const digest = gateComment(payload, { history, upgrade: payload.ok === true && code === 0, graph: JSON.parse(readFileSync(afterGraph, 'utf8')), source });
  process.stdout.write(digest);
  if (opts.md) {
    try { writeFileSync(opts.md, digest); }
    catch (e) { console.error(`[codeweb] gate comment not written: ${(e && e.message) || e}`); }
  }
} catch (e) {
  console.error(`[codeweb] gate error: ${(e && e.message) || e}`);
  code = 2;
} finally {
  try { spawnGit(['-C', repo, 'worktree', 'remove', '--force', wt]); } catch { /* best-effort */ }
  try { rmSync(base, { recursive: true, force: true }); } catch { /* best-effort */ }
}
if (opts['report-only'] && completedRegression && code === 1) {
  console.error('[codeweb] report-only: structural regression verdict retained; this completed finding does not block.');
  code = 0;
}
// OPS-01: report-only also covers exit 2 when its only cause is pre-existing limits (on-incomplete
// fail). New or change-scoped incompleteness and setup errors still fail.
if (opts['report-only'] && preExistingOnly && code === 2) {
  console.error('[codeweb] report-only: inconclusive only because of pre-existing analysis limits outside this change; this does not block.');
  code = 0;
}
process.exitCode = code;
