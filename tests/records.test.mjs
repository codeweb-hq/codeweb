// Process records stay reconciled (PRD-13, PRD-14, PRD-15; ADR-0003 in DECISIONS.md).
//
// These checks pin structure, not wording:
// - every record under reports/ has a row in the reports/README.md register, and the row cites a
//   ruling that exists (an ADR in DECISIONS.md or a file under docs/decisions/), so an
//   agent-generated report cannot land without an owner ruling. ADR-0003 admits only the records
//   kept on 2026-11-28; a new report cannot cite it to approve itself;
// - every report removed since the archive policy began has a row in reports/archive/README.md
//   naming its last commit and the `git show` command that prints it, no kept file links to a
//   removed path, and every relative link into reports/ resolves;
// - every docs/specs/*.md carries a status field, and a shipped or done status names a version the
//   changelog actually released.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, existsSync, statSync } from 'node:fs';
import { join, dirname, normalize } from 'node:path';
import { execFileSync } from 'node:child_process';
import { PLUGIN_ROOT } from './helpers.mjs';

const read = (p) => readFileSync(join(PLUGIN_ROOT, p), 'utf8');
const REPORTS = join(PLUGIN_ROOT, 'reports');

/** Register rows: `| [label](target) | ... | ruling |` lines in reports/README.md. */
function registerRows() {
  return read('reports/README.md').split('\n')
    .filter((l) => /^\|\s*\[[^\]]+\]\([^)]+\)/.test(l))
    .map((l) => {
      const cells = l.split('|').slice(1, -1).map((c) => c.trim());
      const target = cells[0].match(/\]\(([^)]+)\)/)[1].replace(/^\.\//, '');
      return { target, ruling: cells[cells.length - 1] };
    });
}

/** A record is a top-level reports/*.md file or a reports/<dir>/ folder (its files belong to it). */
function records() {
  const out = [];
  for (const name of readdirSync(REPORTS)) {
    if (name === 'README.md' || name === 'archive') continue;
    const isDir = statSync(join(REPORTS, name)).isDirectory();
    if (isDir) out.push(`${name}/`);
    else if (name.endsWith('.md')) out.push(name);
  }
  return out.sort();
}

const registered = (rec, rows) => rows.some((r) =>
  rec.endsWith('/') ? r.target === rec || r.target.startsWith(rec) : r.target === rec);

test('every record under reports/ has a row in the reports/README.md register', () => {
  const rows = registerRows();
  const missing = records().filter((rec) => !registered(rec, rows));
  assert.deepEqual(missing, [],
    `reports/ holds records the register does not list. Add a row to reports/README.md that cites the owner ruling for each:\n${missing.join('\n')}`);
});

test('every register row cites a ruling that exists in DECISIONS.md or docs/decisions/', () => {
  const adrs = new Set([...read('DECISIONS.md').matchAll(/^## (ADR-\d{4})\b/gm)].map((m) => m[1]));
  const rows = registerRows();
  assert.ok(rows.length > 0, 'the register has rows');
  const bad = [];
  for (const { target, ruling } of rows) {
    const adr = ruling.match(/ADR-\d{4}/g) || [];
    const dec = [...ruling.matchAll(/docs\/decisions\/[\w.-]+\.md/g)].map((m) => m[0]);
    if (!adr.length && !dec.length) { bad.push(`${target}: no ruling cited ("${ruling}")`); continue; }
    for (const a of adr) if (!adrs.has(a)) bad.push(`${target}: ${a} is not in DECISIONS.md`);
    for (const d of dec) if (!existsSync(join(PLUGIN_ROOT, d))) bad.push(`${target}: ${d} does not exist`);
  }
  assert.deepEqual(bad, []);
});

// ADR-0003 is the ruling for the records kept on 2026-11-28, and only for them. A report added later
// needs its own dated ruling: another ADR, or a file under docs/decisions/.
const ADR_0003_RECORDS = new Set([
  'IMPROVEMENTS.md', 'COMPETITIVE.md', 'CRO.md', 'FUNNEL.md', 'RETENTION.md', 'REVENUE.md', 'SEO.md',
  'SCAFFOLD.md', 'LAUNCH-KIT.md', 'launch/README.md', 'submissions/README.md',
  'evidence-reconciliation-integration/README.md', 'static-usage-p05-2026-10-01/README.md',
]);

test('only the records kept on 2026-11-28 may cite ADR-0003 as their ruling', () => {
  const selfApproved = registerRows().filter((r) => /ADR-0003/.test(r.ruling) && !ADR_0003_RECORDS.has(r.target))
    .map((r) => r.target);
  assert.deepEqual(selfApproved, [],
    'a new report needs its own dated owner ruling (a new ADR in DECISIONS.md or a docs/decisions/ file), not ADR-0003');
});

test('every register row points at a file or folder that exists', () => {
  const gone = registerRows().map((r) => r.target).filter((t) => !existsSync(join(REPORTS, t)));
  assert.deepEqual(gone, []);
});

/** Archive index rows: `| \`path\` | summary | why | \`sha\` | \`git show sha:path\` |`. */
function archiveRows() {
  return read('reports/archive/README.md').split('\n')
    .filter((l) => /^\|\s*`reports\//.test(l))
    .map((l) => {
      const cells = l.split('|').slice(1, -1).map((c) => c.trim());
      return { path: cells[0].replace(/`/g, ''), sha: cells[3].replace(/`/g, ''), cmd: cells[4].replace(/`/g, '') };
    });
}

const git = (...args) => execFileSync('git', args, { cwd: PLUGIN_ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });

test('reports/archive/ holds only its index; every removed report has a row with a matching git show command', () => {
  assert.deepEqual(readdirSync(join(REPORTS, 'archive')), ['README.md'],
    'superseded reports leave the tree; reports/archive/ keeps only the index');
  const rows = archiveRows();
  assert.ok(rows.length > 0, 'the archive index has rows');
  const bad = [];
  for (const { path, sha, cmd } of rows) {
    if (existsSync(join(PLUGIN_ROOT, path))) bad.push(`${path}: still in the tree`);
    if (!/^[0-9a-f]{7,40}$/.test(sha)) bad.push(`${path}: "${sha}" is not a commit SHA`);
    const want = path.endsWith('/') ? `git show ${sha}:${path}README.md` : `git show ${sha}:${path}`;
    if (cmd !== want) bad.push(`${path}: command should be "${want}", found "${cmd}"`);
  }
  assert.deepEqual(bad, []);
});

// The remediation commit just before the archive policy (ADR-0003). Every report deleted after it
// must have an archive row; reports deleted earlier predate the policy.
const POLICY_BASE = 'ac01ad5';
const isShallow = () => git('rev-parse', '--is-shallow-repository').trim() === 'true';
// POLICY_BASE lives on the remediation history. If a squash merge ever drops it, skip the history
// half rather than crash; the working-tree half still runs.
const hasCommit = (sha) => { try { git('cat-file', '-e', `${sha}^{commit}`); return true; } catch { return false; } };
const lines = (out) => out.split('\n').map((l) => l.trim()).filter(Boolean);

/** Report paths deleted since POLICY_BASE (committed, staged or unstaged), as archive rows name them. */
function deletedReports({ committed }) {
  const deleted = [];
  const moved = new Map();
  const scan = (args) => {
    for (const p of lines(git(...args, '--no-renames', '--diff-filter=D', '--name-only', '--', 'reports/'))) deleted.push(p);
    for (const l of lines(git(...args, '-M', '--diff-filter=R', '--name-status', '--', 'reports/'))) {
      const [, from, to] = l.split('\t');
      if (to && !to.startsWith('reports/archive/')) moved.set(from, to);
    }
  };
  if (committed && hasCommit(POLICY_BASE)) scan(['log', '--format=', `${POLICY_BASE}..HEAD`]);
  scan(['diff', 'HEAD']); // staged and unstaged, so the pre-commit gate catches a deletion before it lands
  const out = new Set();
  for (const p of deleted) {
    if (!p.startsWith('reports/') || p.startsWith('reports/archive/') || p === 'reports/README.md') continue;
    if (moved.has(p) && existsSync(join(PLUGIN_ROOT, moved.get(p)))) continue; // renamed, not removed
    if (existsSync(join(PLUGIN_ROOT, p))) continue; // restored since
    const parts = p.split('/');
    const dir = parts.length > 2 ? `reports/${parts[1]}/` : null;
    out.add(dir && !existsSync(join(PLUGIN_ROOT, dir)) ? dir : p);
  }
  return [...out].sort();
}

test('every report deleted since the archive policy began has an archive row', (t) => {
  const shallow = isShallow();
  if (shallow) t.diagnostic('shallow clone: only uncommitted deletions are checked here; the pre-commit gate checks history');
  const rows = new Set(archiveRows().map((r) => r.path));
  const missing = deletedReports({ committed: !shallow }).filter((p) => !rows.has(p));
  assert.deepEqual(missing, [],
    'add a row to reports/archive/ README.md for each (summary, why it left, last commit, git show command)');
});

test('every archive index command prints its file (skipped only in a shallow clone)', (t) => {
  if (isShallow()) {
    t.skip('shallow clone: the archived commits are not in the object store');
    return;
  }
  const missing = archiveRows().map((r) => r.cmd.replace(/^git show /, ''))
    .filter((obj) => { try { git('cat-file', '-e', obj); return false; } catch { return true; } });
  assert.deepEqual(missing, []);
});

// tests/release-tooling.test.mjs writes a DOCS.md under reports/ in a temporary fixture tree to prove the
// count sweep leaves dated audits alone; that string is a fixture path, not a link.
const LINK_EXEMPT = new Set(['reports/archive/README.md', 'tests/release-tooling.test.mjs', 'CHANGELOG.md', 'docs/changelog-archive.md']);

test('no kept file links to a report that left the tree, and every relative link into reports/ resolves', () => {
  const removed = archiveRows().map((r) => r.path);
  const hit = (target) => removed.some((r) => (r.endsWith('/') ? target.startsWith(r) : target === r));
  const files = git('ls-files').split('\n')
    .filter((f) => /\.(md|mjs|js|json|ya?ml|html|py|sh|toml)$/.test(f) && !LINK_EXEMPT.has(f));
  const bad = [];
  for (const f of files) {
    let text;
    try { text = read(f); } catch { continue; }
    for (const m of text.matchAll(/\]\(([^)\s#]+)/g)) {
      if (/^[a-z]+:/i.test(m[1])) continue;
      if (!/[/.]/.test(m[1])) continue; // placeholder text in quoted copy, e.g. "[codeweb](site)", not a path
      const target = normalize(join(dirname(f), m[1])).replace(/\\/g, '/');
      if (hit(target) || hit(`${target}/`)) bad.push(`${f}: links ${m[1]}`);
      else if (target.startsWith('reports/') && !existsSync(join(PLUGIN_ROOT, target))) bad.push(`${f}: links ${m[1]}, which does not exist`);
    }
    for (const r of removed) if (text.includes(r)) bad.push(`${f}: names ${r}`);
  }
  assert.deepEqual(bad, [], 'point these at reports/archive/README.md or drop the link');
});

test('every docs/specs file carries a status, and a shipped or done status names a released version', () => {
  const released = new Set(
    [read('CHANGELOG.md'), read('docs/changelog-archive.md')]
      .flatMap((t) => [...t.matchAll(/^## \[(\d+\.\d+\.\d+)\]/gm)].map((m) => m[1])));
  const STATUS = /^status: (proposed|building|abandoned|(shipped|done)@v(\d+\.\d+\.\d+))$/m;
  const bad = [];
  for (const f of readdirSync(join(PLUGIN_ROOT, 'docs', 'specs')).filter((n) => n.endsWith('.md'))) {
    const text = read(`docs/specs/${f}`);
    const m = text.match(STATUS);
    if (!m) { bad.push(`${f}: no "status:" line (proposed | building | shipped@vX.Y.Z | done@vX.Y.Z | abandoned)`); continue; }
    if (m[3] && !released.has(m[3])) bad.push(`${f}: ${m[1]} names v${m[3]}, which no changelog section released`);
    if (m[2] === 'shipped' && /^\W*status:?\W*.*\bunreleased\b/im.test(text.replace(STATUS, ''))) {
      bad.push(`${f}: status says ${m[1]} but the prose still says unreleased`);
    }
  }
  assert.deepEqual(bad, []);
});
