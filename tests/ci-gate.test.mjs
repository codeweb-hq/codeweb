import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  runNode,
  script,
  tmpDir,
  cleanup,
  writeTree,
  PLUGIN_ROOT,
  fixtureGitIdentity,
} from './helpers.mjs';

const hasGit = spawnSync('git', ['--version'], { encoding: 'utf8' }).status === 0;

const COMPUTE = `export function compute(x) {
  let total = 0;
  for (let i = 0; i < x; i++) {
    if (i % 2 === 0) total += i * 3;
    else total -= i;
  }
  const scaled = total * 2 + 7;
  return scaled > 100 ? scaled - 100 : scaled;
}
`;

function repoWithBase() {
  const repo = tmpDir('codeweb-gaterepo-');
  const gitC = (...args) => {
    const r = spawnSync('git', ['-C', repo, ...args], { encoding: 'utf8' });
    if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`);
    return r;
  };
  gitC('init', '-q');
  const identity = fixtureGitIdentity();
  gitC('config', 'user.email', identity.email);
  gitC('config', 'user.name', identity.name);
  gitC('config', 'commit.gpgsign', 'false');
  writeTree(repo, { 'src/a.js': COMPUTE });
  gitC('add', '-A'); gitC('commit', '-q', '-m', 'base');
  const base = gitC('rev-parse', 'HEAD').stdout.trim();
  return { repo, base };
}

test('ci-gate fails (exit 1) when the working tree introduces a new duplication', { skip: hasGit ? false : 'git not available' }, () => {
  const { repo, base } = repoWithBase();
  try {
    // working-tree change: a byte-identical copy -> a new body-confirmed duplication vs base
    writeTree(repo, { 'src/b.js': COMPUTE });
    const r = runNode(script('ci-gate.mjs'), ['--base', base, '--repo', repo, '--target', 'src']);
    assert.equal(r.status, 1, `expected the gate to fail; stdout:\n${r.stdout}\nstderr:\n${r.stderr}`);
    assert.match(r.stdout + r.stderr, /regress|duplicat/i, 'reports why it failed');
  } finally {
    cleanup(repo);
  }
});

test('ci-gate passes (exit 0) when the working tree matches base', { skip: hasGit ? false : 'git not available' }, () => {
  const { repo, base } = repoWithBase();
  try {
    const r = runNode(script('ci-gate.mjs'), ['--base', base, '--repo', repo, '--target', 'src']);
    assert.equal(r.status, 0, `expected the gate to pass; stdout:\n${r.stdout}\nstderr:\n${r.stderr}`);
  } finally {
    cleanup(repo);
  }
});

test('ac_21: ci-gate --md carries real duplication evidence and commit-pinned subdirectory links without changing the verdict', { skip: hasGit ? false : 'git not available' }, () => {
  const { repo, base } = repoWithBase();
  try {
    writeTree(repo, { 'src/b.js': COMPUTE }); // duplication -> failing gate
    assert.equal(spawnSync('git', ['-C', repo, 'add', 'src/b.js']).status, 0);
    assert.equal(spawnSync('git', ['-C', repo, 'commit', '-q', '-m', 'duplicate']).status, 0);
    const head = spawnSync('git', ['-C', repo, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).stdout.trim();
    const md = join(repo, 'gate.md');
    const r = runNode(script('ci-gate.mjs'), ['--base', base, '--repo', repo, '--target', './src', '--md', md], {
      env: { GITHUB_SERVER_URL: 'https://github.com', GITHUB_REPOSITORY: 'acme/project', GITHUB_SHA: base, CODEWEB_HEAD_SHA: 'e'.repeat(40) },
    });
    assert.equal(r.status, 1, 'verdict unchanged by the digest');
    assert.match(readFileSync(md, 'utf8'), /Commit `eeeeeee`/, 'the digest names the PR head commit it describes');
    const body = readFileSync(md, 'utf8');
    assert.match(body, /^<!-- codeweb-gate --><!-- codeweb-gate:target=src -->/, 'sticky-comment marker leads the body and names the target');
    assert.match(body, /❌ \d+ regression type/, 'verdict in the headline');
    assert.match(body, /New duplication findings/, 'names the regression class');
    assert.ok(body.includes(`https://github.com/acme/project/blob/${head}/src/b.js#L1`), body);
    assert.ok(body.includes(`https://github.com/acme/project/blob/${head}/src/a.js#L1`), body);
    assert.doesNotMatch(body, new RegExp(`/blob/${base}/`), 'uses analyzed HEAD, not an unrelated environment SHA');
    assert.match(body, /Evidence:/);
    assert.match(body, /confidence: high/);
    assert.match(body, /body similarity: 100%/);
    assert.match(body, /Compare the implementations/);
  } finally {
    cleanup(repo);
  }
});

test('ac_21: dirty source locations stay plain text for untracked, modified and staged files', { skip: hasGit ? false : 'git not available' }, () => {
  for (const state of ['untracked', 'modified', 'staged']) {
    const { repo, base } = repoWithBase();
    const git = (...args) => {
      const r = spawnSync('git', ['-C', repo, ...args], { encoding: 'utf8' });
      assert.equal(r.status, 0, r.stderr);
    };
    try {
      if (state !== 'untracked') {
        writeTree(repo, { 'src/b.js': 'export function unrelated() { return 1; }\n' });
        git('add', 'src/b.js'); git('commit', '-q', '-m', 'second source');
      }
      writeTree(repo, { 'src/b.js': COMPUTE });
      if (state === 'staged') git('add', 'src/b.js');
      const md = join(repo, 'gate.md');
      const r = runNode(script('ci-gate.mjs'), ['--base', base, '--repo', repo, '--target', 'src', '--md', md], {
        env: { GITHUB_SERVER_URL: 'https://github.com', GITHUB_REPOSITORY: 'acme/project' },
      });
      assert.equal(r.status, 1, `${state}: ${r.stderr}`);
      const body = readFileSync(md, 'utf8');
      assert.match(body, /src\/b\.js:1/, `${state}: location remains useful`);
      assert.doesNotMatch(body, /https:\/\/github\.com\/acme\/project\/blob\//, `${state}: HEAD does not contain analyzed bytes`);
      assert.match(body, /New duplication findings/);
    } finally { cleanup(repo); }
  }
});

test('ci-gate without --base exits 2 (usage)', () => {
  const r = runNode(script('ci-gate.mjs'), []);
  assert.equal(r.status, 2);
});

test('ci-gate exits 2 (not a crash) when the base ref cannot be resolved', { skip: hasGit ? false : 'git not available' }, () => {
  const { repo } = repoWithBase();
  try {
    // an unresolvable base must fail gracefully via the cleanup path (throw -> catch -> finally),
    // never a bare process.exit that would leak the scratch worktree
    const r = runNode(script('ci-gate.mjs'), ['--base', '0000000000000000000000000000000000000000', '--repo', repo, '--target', 'src']);
    assert.equal(r.status, 2, `expected a graceful exit 2; stderr:\n${r.stderr}`);
    assert.match(r.stderr, /worktree|base/i, 'explains the base could not be materialized');
  } finally {
    cleanup(repo);
  }
});

// #15 (IMPROVEMENTS.md): the REUSABLE action carries the gate-as-reviewer — adopters get the
// same sticky structural-review comment codeweb's own PRs get (opt-in, fork-safe).
test('the composite action ships the sticky-comment reviewer, opt-in and fork-safe', () => {
  const yml = readFileSync(join(PLUGIN_ROOT, '.github', 'actions', 'codeweb-gate', 'action.yml'), 'utf8');
  assert.match(yml, /comment:\n/, 'comment input exists');
  assert.match(yml, /default: 'false'/, 'comment is opt-in');
  assert.match(yml, /--md "\$RUNNER_TEMP\/codeweb-gate\.md"/, 'the digest is produced for the comment');
  // T1.7 (SEC-16, OPS-15, OPS-06): one tested module owns the sticky logic — author check,
  // pagination, per-target marker, stale notice — instead of an inline marker scan.
  assert.match(yml, /process\.env\.CODEWEB_ROOT, 'scripts', 'lib', 'gate-sticky\.mjs'/, 'the action runs the shared sticky-comment module from its own checkout (T5.2)');
  assert.match(yml, /syncGateComment\(/, 'posts or updates in place through the module');
  assert.match(yml, /target: process\.env\.CODEWEB_TARGET, root: process\.env\.GITHUB_WORKSPACE/, 'the comment is keyed by the gated target, relative to the repo like ci-gate');
  assert.match(yml, /rm -f "\$RUNNER_TEMP\/codeweb-gate\.md"/, 'a previous run\'s digest is never reposted');
  assert.match(yml, /CODEWEB_HEAD_SHA: \$\{\{ github\.event\.pull_request\.head\.sha \}\}/, 'the digest names the PR head');
  assert.doesNotMatch(yml, /per_page: 100,\s*\}\);\s*const mine = comments\.find/, 'no unpaginated, author-blind marker scan');
  // ERRORS #3: the gate step always exits 0 and records ci-gate's REAL code as an output, so the
  // comment still posts first AND the enforce step can tell exit 1 (regression) from exit 2 (setup).
  assert.match(yml, /echo "code=\$\?" >> "\$GITHUB_OUTPUT"/, 'the real exit code is captured');
  assert.match(yml, /steps\.gate\.outputs\.code != '0'/, 'comment posts before the verdict enforces');
  assert.match(yml, /Enforce gate verdict/, 'the verdict still fails the job');
  assert.match(yml, /found structural regressions/, 'exit 1 keeps the regression message');
  assert.match(yml, /incomplete analysis or a setup problem/, 'exit 2 names both inconclusive causes');
  assert.match(yml, /See the diagnostics/, 'inconclusive results direct users to evidence');
  assert.match(yml, /pull-requests: write/, 'permission requirement documented in the input description');
});

// AC-41 narrows AC-27: a NEW diagnostic in a changed file stays inconclusive, and report-only does
// not relax it (only pre-existing-limit-only results are relaxed).
test('ac_27: CI gate contains a new diagnostic in a changed file and renders its location', { skip: hasGit ? false : 'git not available' }, () => {
  const { repo, base } = repoWithBase();
  try {
    writeTree(repo, { 'src/a.js': 'function helper() {} export function compute(x) { return x; }\n' });
    const md = join(repo, 'gate.md');
    const r = runNode(script('ci-gate.mjs'), ['--base', base, '--repo', repo, '--target', 'src', '--md', md]);
    assert.equal(r.status, 2, r.stdout + r.stderr);
    assert.match(r.stdout, /gate inconclusive/);
    assert.doesNotMatch(r.stdout, /ok — no structural regressions/);
    const advisory = runNode(script('ci-gate.mjs'), ['--base', base, '--repo', repo, '--target', 'src', '--report-only']);
    assert.equal(advisory.status, 2, advisory.stdout + advisory.stderr);
    assert.match(advisory.stdout, /gate inconclusive/);
    const text = readFileSync(md, 'utf8');
    assert.match(text, /gate inconclusive/);
    assert.match(text, /src\/a\.js:1/);
    assert.match(text, /export function compute/);
    assert.match(text, /new in this change/);
    assert.doesNotMatch(text, /github\.com\/sponsors\//, 'no sponsor ask on an inconclusive gate');
  } finally { cleanup(repo); }
});

// OPS-02 / OPS-03 (T2.6): cycles are identified by the edges that close them and duplication by
// body, so refactors inside a cycle and file moves pass while real regressions stay red.
function gitFixture(tree) {
  const repo = tmpDir('codeweb-gate26-');
  const git = (...args) => {
    const r = spawnSync('git', ['-C', repo, ...args], { encoding: 'utf8' });
    if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`);
    return r;
  };
  git('init', '-q');
  const identity = fixtureGitIdentity();
  git('config', 'user.email', identity.email);
  git('config', 'user.name', identity.name);
  git('config', 'commit.gpgsign', 'false');
  writeTree(repo, tree);
  git('add', '-A'); git('commit', '-q', '-m', 'base');
  return { repo, git, base: git('rev-parse', 'HEAD').stdout.trim() };
}
const gate = (repo, base) => runNode(script('ci-gate.mjs'), ['--base', base, '--repo', repo, '--target', 'src']);
const shown = (r) => `stdout:\n${r.stdout}\nstderr:\n${r.stderr}`;

const CYCLE3 = {
  'src/a.js': "import { bee } from './b.js';\nexport function alpha(x) {\n  return bee(x) + 1;\n}\n",
  'src/b.js': "import { sea } from './c.js';\nexport function bee(x) {\n  return sea(x) * 2;\n}\n",
  'src/c.js': "import { alpha } from './a.js';\nexport function sea(x) {\n  return x + 1;\n}\nexport function useAlpha(x) {\n  return alpha(x) - 1;\n}\n",
};

test('OPS-02: shrinking a cycle passes with no new or broken cycle', { skip: hasGit ? false : 'git not available' }, () => {
  const { repo, base } = gitFixture(CYCLE3);
  try {
    // move useAlpha from c to b: a new b -> a edge, but a and b were already in one cycle
    writeTree(repo, {
      'src/b.js': "import { sea } from './c.js';\nimport { alpha } from './a.js';\nexport function bee(x) {\n  return sea(x) * 2;\n}\nexport function useAlpha(x) {\n  return alpha(x) - 1;\n}\n",
      'src/c.js': "export function sea(x) {\n  return x + 1;\n}\n",
    });
    const r = gate(repo, base);
    assert.equal(r.status, 0, shown(r));
    assert.match(r.stdout, /cycles \+0 −0/, shown(r));
  } finally { cleanup(repo); }
});

test('OPS-02: renaming a file inside a cycle passes', { skip: hasGit ? false : 'git not available' }, () => {
  const { repo, git, base } = gitFixture(CYCLE3);
  try {
    git('mv', 'src/c.js', 'src/sea.js');
    writeTree(repo, { 'src/b.js': CYCLE3['src/b.js'].replace('./c.js', './sea.js') });
    const r = gate(repo, base);
    assert.equal(r.status, 0, shown(r));
    assert.match(r.stdout, /cycles \+0 −0/, shown(r));
  } finally { cleanup(repo); }
});

test('OPS-02: adding a back-import that closes a cycle still fails', { skip: hasGit ? false : 'git not available' }, () => {
  const { repo, base } = gitFixture({
    'src/a.js': CYCLE3['src/a.js'],
    'src/b.js': "export function bee(x) {\n  return x * 2;\n}\n",
  });
  try {
    writeTree(repo, { 'src/b.js': "import { alpha } from './a.js';\nexport function bee(x) {\n  return x > 9 ? alpha(x - 1) : x * 2;\n}\n" });
    const r = gate(repo, base);
    assert.equal(r.status, 1, shown(r));
    assert.match(r.stdout, /New dependency cycles/, shown(r));
    assert.match(r.stdout, /src\/a\.js → src\/b\.js/, shown(r));
  } finally { cleanup(repo); }
});

const RECORDS = (name, v = 'row') => `export function ${name}(rows) {
  const out = [];
  for (const ${v} of rows) {
    if (!${v} || typeof ${v} !== 'object') continue;
    const id = String(${v}.id || '').trim();
    if (!id) continue;
    const label = (${v}.label || id).toLowerCase();
    const tags = Array.isArray(${v}.tags) ? ${v}.tags.filter(Boolean) : [];
    out.push({ id, label, tags, score: Number(${v}.score) || 0 });
  }
  out.sort((x, y) => y.score - x.score);
  return out;
}
`;

test('OPS-03: moving a file that holds an existing duplicate passes', { skip: hasGit ? false : 'git not available' }, () => {
  const { repo, git, base } = gitFixture({ 'src/one.js': RECORDS('normalizeRecords'), 'src/two.js': RECORDS('normalizeRecords') });
  try {
    git('mv', 'src/two.js', 'src/records.js');
    const r = gate(repo, base);
    assert.equal(r.status, 0, shown(r));
    assert.match(r.stdout, /overlaps \+0 −0/, shown(r));
  } finally { cleanup(repo); }
});

test('OPS-03: a copy under a new name fails and names both sites', { skip: hasGit ? false : 'git not available' }, () => {
  const { repo, base } = gitFixture({ 'src/one.js': RECORDS('normalizeRecords') });
  try {
    // a lightly edited paste: new name, one changed and one extra statement (84% token similarity)
    const copy = RECORDS('cleanRecords')
      .replace('Number(row.score) || 0', 'Number(row.score) * 2 || 0')
      .replace('    out.push(', '    if (tags.length > 9) tags.length = 9;\n    out.push(');
    writeTree(repo, { 'src/two.js': copy });
    const r = gate(repo, base);
    assert.equal(r.status, 1, shown(r));
    assert.match(r.stdout, /New duplication findings/, shown(r));
    assert.match(r.stdout, /cleanRecords\\?` \(new\) duplicates \\?`normalizeRecords/, shown(r));
    assert.match(r.stdout, /src\/one\.js:1/, shown(r));
    assert.match(r.stdout, /src\/two\.js:1/, shown(r));
  } finally { cleanup(repo); }
});

test('OPS-03: a copy with renamed identifiers fails; an unrelated new function passes', { skip: hasGit ? false : 'git not available' }, () => {
  const { repo, base } = gitFixture({ 'src/one.js': RECORDS('normalizeRecords') });
  try {
    writeTree(repo, { 'src/two.js': RECORDS('cleanRecords', 'rec').replace('Number(rec.score) || 0', 'Number(rec.score) * 2 || 0') });
    const renamed = gate(repo, base);
    assert.equal(renamed.status, 1, shown(renamed));
    assert.match(renamed.stdout, /cleanRecords\\?` \(new\) duplicates \\?`normalizeRecords/, shown(renamed));
    writeTree(repo, { 'src/two.js': `export function histogram(values, buckets) {
  const lo = Math.min(...values), hi = Math.max(...values);
  const width = (hi - lo) / buckets || 1;
  const counts = new Array(buckets).fill(0);
  for (const v of values) {
    const i = Math.min(buckets - 1, Math.floor((v - lo) / width));
    counts[i] += 1;
  }
  return counts.map((c, i) => ({ from: lo + i * width, count: c }));
}
` });
    const unrelated = gate(repo, base);
    assert.equal(unrelated.status, 0, shown(unrelated));
    assert.match(unrelated.stdout, /overlaps \+0 −0/, shown(unrelated));
  } finally { cleanup(repo); }
});

// T2.3 verifier: a top-level import must not pull the imported module's diagnostics into the change.
const HEADERS = `export class Headers {
  build(src) {
    let obj = Object.create(null),
      n = 0;
    for (const k of Object.keys(src)) { obj[k] = src[k]; n++; }
    return n ? obj : null;
  }
}
`;

test('T2.6: a harmless top-level import does not make the gate inconclusive', { skip: hasGit ? false : 'git not available' }, () => {
  const { repo, base } = gitFixture({
    'src/headers.js': HEADERS,
    'src/util.js': "export function trim(v) {\n  return String(v).trim();\n}\n",
  });
  try {
    writeTree(repo, { 'src/util.js': "import { Headers } from './headers.js';\nexport function trim(v) {\n  return String(v).trim();\n}\n" });
    const r = gate(repo, base);
    assert.equal(r.status, 0, shown(r));
    assert.match(r.stdout, /Pre-existing analysis limits/, shown(r));
  } finally { cleanup(repo); }
});

test('T2.6: a changed callee does not pull diagnostics outside the caller file\'s top-level code', { skip: hasGit ? false : 'git not available' }, () => {
  const { repo, base } = gitFixture({
    'src/util.js': "export function trim(v) {\n  return String(v).trim();\n}\n",
    'src/main.js': "import { trim } from './util.js';\n" + HEADERS.replace('export class Headers', 'class Headers') + "trim(' x ');\nnew Headers().build({});\n",
  });
  try {
    writeTree(repo, { 'src/util.js': "export function trim(v) {\n  return String(v ?? '').trim();\n}\n" });
    const r = gate(repo, base);
    assert.equal(r.status, 0, shown(r));
  } finally { cleanup(repo); }
});

// T2.3 verifier: an import that stays must not hide a removed call. Lost callers count call, ref
// and inherit edges; a symbol still exported or imported is listed but does not block.
test('T2.6: removing a call while keeping its import still reports the lost caller', { skip: hasGit ? false : 'git not available' }, () => {
  const { repo, base } = gitFixture({
    'src/b.js': "export function helper(x) {\n  return x * 2;\n}\n",
    'src/a.js': "import { helper } from './b.js';\nexport function useIt(x) {\n  return helper(x) + 1;\n}\n",
  });
  try {
    writeTree(repo, { 'src/a.js': "import { helper } from './b.js';\nexport function useIt(x) {\n  return x + 1;\n}\n" });
    const r = gate(repo, base);
    assert.equal(r.status, 0, shown(r));
    assert.match(r.stdout, /Exported or imported symbols that lost all callers \(not blocking\)/, shown(r));
    assert.match(r.stdout, /- `helper` · src\/b\.js:1/, shown(r));
  } finally { cleanup(repo); }
});

// T2.6 verifier: ids of same-name declarations carry their line, so a shift can hand an id to a
// sibling and make an untouched declaration look added. An unchanged body under the same label in
// the same file is not new code and must not read as a copy.
const OVERLOAD_7 = (name) => `export function ${name}<
  Input extends ReadonlyArray<string>,
  Output extends Record<string, number> = Record<string, number>,
>(params: {
  input: Input;
  output: Output;
}): Pipeline<Input, Output>;
`;
const PIPELINE = `export type Pipeline<I, O> = { input: I; output: O };
export function pipeline(): Pipeline<[], {}>;
export function pipeline<Input extends ReadonlyArray<string>>(params: {
  input: Input;
}): Pipeline<Input, {}>;
${OVERLOAD_7('pipeline')}export function pipeline(params?: any): any {
  return params ?? {};
}
`;

// T2.6 re-verify: same-label copies inside one file. Labels are bare names, so "the file already held
// this body under this label" must compare counts, or a pasted second copy reads as old code.
const NORMALIZE = `  normalize(input) {
    const out = [];
    for (const item of input) {
      if (item == null) continue;
      const key = String(item.key).trim().toLowerCase();
      const value = typeof item.value === 'string' ? item.value.trim() : item.value;
      if (!key) continue;
      out.push({ key, value, seen: out.length });
    }
    out.sort((a, b) => a.key.localeCompare(b.key));
    return out;
  }
`;
test('T2.6: a method pasted into another class in the same file is a new copy', { skip: hasGit ? false : 'git not available' }, () => {
  const { repo, base } = gitFixture({ 'src/model.js': `export class A {\n${NORMALIZE}}\n` });
  try {
    writeTree(repo, { 'src/model.js': `export class A {\n${NORMALIZE}}\n\nexport class Bz {\n${NORMALIZE}}\n` });
    const r = gate(repo, base);
    assert.equal(r.status, 1, shown(r));
    assert.match(r.stdout, /\\?`normalize\\?` \(new\) duplicates \\?`normalize\\?`/, shown(r));
    assert.match(r.stdout, /Sites: src\/model\.js:2 · src\/model\.js:17/, shown(r));
  } finally { cleanup(repo); }
});

test('T2.6: a line shift that swaps same-name overload ids is not a new copy', { skip: hasGit ? false : 'git not available' }, () => {
  // the 3-line overload sits 3 lines above the 7-line one; mini.ts holds a copy of the 7-line one
  const { repo, base } = gitFixture({
    'src/pipeline.ts': PIPELINE,
    'src/mini.ts': "import type { Pipeline } from './pipeline';\n" + OVERLOAD_7('miniPipeline') + 'export function miniPipeline(params?: any): any {\n  return params ?? null;\n}\n',
  });
  try {
    writeTree(repo, { 'src/pipeline.ts': '// one\n// two\n// three\n' + PIPELINE });
    const r = gate(repo, base);
    assert.equal(r.status, 0, shown(r));
    assert.match(r.stdout, /overlaps \+0 −0/, shown(r));
  } finally { cleanup(repo); }
});
