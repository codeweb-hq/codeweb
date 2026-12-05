// T0.7 (OPS-08, QA-08): protect main. The ruleset itself lives in .github/rulesets/main.json and
// is applied by repo-settings.yml (or imported by hand), so what these tests pin is the code side:
// - the ruleset requires PRs and the checks `check`, `ci-required` and `self-gate`;
// - each required check names a job that reports on EVERY pull request (a path-filtered workflow
//   never reports, and a required check that never reports blocks every PR forever);
// - `ci-required` aggregates every other ci.yml job, so a new job cannot escape the requirement and
//   matrix changes never rename a required check;
// - repo-settings.yml creates or updates the ruleset by name, with no ${{ }} inside `run:`.
// The behavioral tests run the workflows' REAL `run:` blocks under bash with a stub `curl`.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync, cpSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PLUGIN_ROOT } from './helpers.mjs';

const read = (...p) => readFileSync(join(PLUGIN_ROOT, ...p), 'utf8');
const wf = (name) => read('.github', 'workflows', name);
const ruleset = JSON.parse(read('.github', 'rulesets', 'main.json'));
const GITHUB_ACTIONS_APP = 15368; // the GitHub Actions integration (app) id

// The steps run under bash with jq, as on ubuntu-latest. Windows CI legs lack that toolset.
const tool = (name) => spawnSync('sh', ['-c', `command -v ${name}`]).status === 0;
const canRun = process.platform !== 'win32' && ['bash', 'jq'].every(tool);
const skip = canRun ? false : 'needs bash and jq (the ubuntu-latest toolset)';

// Top-level jobs of a workflow: Map(jobId -> block text). Text-level on purpose (zero deps).
function jobs(text) {
  const lines = text.slice(text.search(/^jobs:\s*$/m)).split('\n').slice(1);
  const out = new Map();
  let cur = null;
  for (const l of lines) {
    const m = /^ {2}([A-Za-z0-9_-]+):\s*$/.exec(l);
    if (m) { cur = m[1]; out.set(cur, []); continue; }
    if (/^\S/.test(l)) break;
    if (cur) out.get(cur).push(l);
  }
  return new Map([...out].map(([k, v]) => [k, v.join('\n')]));
}

// The job ids a job block lists under `needs:` (inline list, block list, or a single id).
function needsOf(block) {
  const inline = /^ {4}needs:\s*\[([^\]]*)\]/m.exec(block);
  if (inline) return inline[1].split(',').map((s) => s.trim()).filter(Boolean);
  const list = /^ {4}needs:\s*\n((?: {6}- .*\n?)+)/m.exec(block);
  if (list) return list[1].split('\n').map((s) => s.replace(/^\s*- /, '').trim()).filter(Boolean);
  const one = /^ {4}needs:\s*([A-Za-z0-9_-]+)\s*$/m.exec(block);
  return one ? [one[1]] : [];
}

// Cut the literal `run: |` block of the step named `name` out of a workflow text.
function stepRun(text, name) {
  const lines = text.split('\n');
  const at = lines.findIndex((l) => l.trim() === `- name: ${name}`);
  assert.ok(at !== -1, `workflow has a step named "${name}"`);
  const stepIndent = lines[at].indexOf('-');
  for (let i = at + 1; i < lines.length; i++) {
    const l = lines[i];
    if (l.trim() && l.search(/\S/) <= stepIndent) break;
    if (/^\s*run:\s*\|\s*$/.test(l)) {
      const keyIndent = l.search(/\S/);
      const body = [];
      for (let j = i + 1; j < lines.length; j++) {
        const b = lines[j];
        if (b.trim() && b.search(/\S/) <= keyIndent) break;
        body.push(b);
      }
      const ind = Math.min(...body.filter((b) => b.trim()).map((b) => b.search(/\S/)));
      return body.map((b) => b.slice(ind)).join('\n');
    }
  }
  assert.fail(`step "${name}" has no literal run: | block`);
}

// Every `run:` body in a text (single-line and block form).
function runBodies(text) {
  const lines = text.split('\n');
  const out = [];
  for (let i = 0; i < lines.length; i++) {
    const m = /^(\s*)(?:- )?run:\s*(.*)$/.exec(lines[i]);
    if (!m) continue;
    if (m[2] && m[2] !== '|') { out.push(m[2]); continue; }
    const keyIndent = lines[i].search(/\S/);
    const body = [];
    for (let j = i + 1; j < lines.length; j++) {
      if (lines[j].trim() && lines[j].search(/\S/) <= keyIndent) break;
      body.push(lines[j]);
    }
    out.push(body.join('\n'));
  }
  return out;
}

// A scratch workspace: cwd for the step, a bin/ of stubs prepended to PATH, and a call log.
function workspace() {
  const dir = mkdtempSync(join(tmpdir(), 'codeweb-ruleset-'));
  const bin = join(dir, 'bin');
  mkdirSync(bin);
  const log = join(dir, 'calls.log');
  writeFileSync(log, '');
  const stub = (name, body) => {
    const p = join(bin, name);
    writeFileSync(p, `#!/bin/sh\n${body}\n`);
    chmodSync(p, 0o755);
  };
  const run = (script, env = {}) => {
    writeFileSync(join(dir, 'step.sh'), script);
    // `shell: bash` in the workflow means `bash --noprofile --norc -eo pipefail {0}`.
    const r = spawnSync('bash', ['--noprofile', '--norc', '-eo', 'pipefail', join(dir, 'step.sh')], {
      cwd: dir,
      encoding: 'utf8',
      env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, CALLS: log, RUNNER_TEMP: dir, ...env },
    });
    return { ...r, calls: readFileSync(log, 'utf8').split('\n').filter(Boolean) };
  };
  return { dir, stub, run, done: () => rmSync(dir, { recursive: true, force: true }) };
}

// ---- ci.yml: one stable aggregate check ----------------------------------------------------------

const ci = wf('ci.yml');
const ciJobs = jobs(ci);

test('ci.yml: ci-required needs every other ci job, so no job escapes the requirement', () => {
  assert.ok(ciJobs.has('ci-required'), 'ci.yml has a ci-required job');
  const others = [...ciJobs.keys()].filter((j) => j !== 'ci-required').sort();
  assert.ok(others.length >= 5, `ci.yml jobs parsed: ${others.join(', ')}`);
  assert.deepEqual(needsOf(ciJobs.get('ci-required')).sort(), others);
});

test('ci.yml: ci-required runs even when a needed job fails, and reads results through env', () => {
  const job = ciJobs.get('ci-required');
  // always(), not !cancelled(): a skipped ci-required would count as passing.
  assert.match(job, /^ {4}if:\s*always\(\)\s*$/m);
  assert.match(job, /NEEDS:\s*\$\{\{\s*toJSON\(needs\)\s*\}\}/);
  for (const body of runBodies(job)) assert.doesNotMatch(body, /\$\{\{/, 'no ${{ }} inside run:');
});

test('ci-required step: passes only when every needed job succeeded', { skip }, () => {
  const ws = workspace();
  try {
    const script = stepRun(ci, 'Every needed ci job succeeded');
    const needs = (results) => JSON.stringify(Object.fromEntries(
      Object.entries(results).map(([k, result]) => [k, { result, outputs: {} }])));
    const ok = ws.run(script, { NEEDS: needs({ test: 'success', bench: 'success' }) });
    assert.equal(ok.status, 0, ok.stdout + ok.stderr);
    for (const bad of ['failure', 'cancelled', 'skipped']) {
      const r = ws.run(script, { NEEDS: needs({ test: 'success', bench: bad }) });
      assert.equal(r.status, 1, `a ${bad} job must fail ci-required`);
      assert.match(r.stdout, /::error::.*bench/, `the ${bad} job is named`);
    }
    const none = ws.run(script, { NEEDS: '{}' });
    assert.equal(none.status, 1, 'an empty needs list must fail, not pass vacuously');
  } finally { ws.done(); }
});

// ---- the ruleset -----------------------------------------------------------------------------------

const rule = (type) => ruleset.rules.find((r) => r.type === type);

test('ruleset: active on the default branch, requires PRs, blocks force-push and deletion', () => {
  assert.equal(ruleset.name, 'main');
  assert.equal(ruleset.target, 'branch');
  assert.equal(ruleset.enforcement, 'active');
  assert.deepEqual(ruleset.conditions, { ref_name: { include: ['~DEFAULT_BRANCH'], exclude: [] } });
  for (const t of ['pull_request', 'required_status_checks', 'non_fast_forward', 'deletion']) {
    assert.ok(rule(t), `rule ${t} present`);
  }
});

test('ruleset: required checks are check, ci-required and gate, each pinned to GitHub Actions', () => {
  const p = rule('required_status_checks').parameters;
  assert.deepEqual(p.required_status_checks.map((c) => c.context).sort(), ['check', 'ci-required', 'self-gate']);
  for (const c of p.required_status_checks) {
    assert.equal(c.integration_id, GITHUB_ACTIONS_APP, `${c.context} must come from GitHub Actions, not any status poster`);
    assert.doesNotMatch(c.context, /[()]/, 'never a matrix leg name');
  }
  assert.equal(p.strict_required_status_checks_policy, false);
});

// Lead ruling: with one maintainer, code-owner review would make every PR touching an owned file
// unmergeable (authors cannot approve their own PRs), and the only way out, an admin bypass, would
// also let red CI through. CODEOWNERS still auto-requests the owner as a notification.
test('ruleset: PRs need no review for a solo maintainer; code-owner review waits for a second one', () => {
  const p = rule('pull_request').parameters;
  assert.equal(p.require_code_owner_review, false);
  assert.equal(p.required_approving_review_count, 0);
  assert.equal(p.dismiss_stale_reviews_on_push, false);
  assert.ok(!ruleset.bypass_actors.some((a) => a.actor_type === 'RepositoryRole'), 'no admin bypass');
  assert.match(read('.github', 'rulesets', 'README.md'), /code-owner review turns on once a second maintainer exists \(see T12\.4 \/ PRD-20\)/i);
});

test('ruleset: the only bypass is the GitHub Actions integration, documented with its risk', () => {
  assert.deepEqual(ruleset.bypass_actors, [
    { actor_id: GITHUB_ACTIONS_APP, actor_type: 'Integration', bypass_mode: 'always' },
  ]);
  const readme = read('.github', 'rulesets', 'README.md');
  assert.match(readme, /contents: write/);
  assert.match(readme, /T5\.7/);
  assert.match(readme, /acquisition-ledger\.yml/);
  assert.match(readme, /release\.yml/);
});

// Every required check must name a job that reports on every PR. A workflow skipped by a
// `paths:` filter leaves its check pending forever; a job skipped by `if:` reports success.
test('ruleset: each required check is a job that reports on every pull request', () => {
  const owners = { check: 'check.yml', 'ci-required': 'ci.yml', 'self-gate': 'codeweb-gate.yml' };
  for (const { context } of rule('required_status_checks').parameters.required_status_checks) {
    const text = wf(owners[context]);
    assert.ok(jobs(text).has(context), `${owners[context]} has a job named ${context}`);
    const on = text.slice(text.search(/^on:/m), text.search(/^(permissions|jobs):/m));
    assert.match(on, /pull_request/, `${owners[context]} runs on pull_request`);
    assert.doesNotMatch(on, /paths(-ignore)?:/, `${owners[context]} must not path-filter its trigger`);
  }
});

test('codeweb-gate.yml: PRs that do not touch scripts/ pass gate quickly; the rest run it in full', () => {
  const gate = wf('codeweb-gate.yml');
  const job = jobs(gate).get('self-gate');
  const steps = job.split(/\n {6}- /).slice(1);
  const scopeAt = steps.findIndex((s) => /^name: Does this PR change scripts\//.test(s));
  assert.equal(scopeAt, 0, 'the scope step runs first, before checkout');
  assert.match(steps[0], /id: scope/);
  for (const body of runBodies(steps[0])) assert.doesNotMatch(body, /\$\{\{/, 'no ${{ }} inside run:');
  for (const s of steps.slice(1)) {
    assert.match(s, /if: .*steps\.scope\.outputs\.scripts == 'true'/, `step gated on scope:\n${s.split('\n')[0]}`);
  }
});

test('gate scope step: reports scripts=true when a file under scripts/ changed', { skip }, () => {
  const ws = workspace();
  try {
    const script = stepRun(wf('codeweb-gate.yml'), 'Does this PR change scripts/?');
    ws.stub('gh', 'echo "gh $*" >> "$CALLS"; printf "%s\\n" $FILES');
    const out = join(ws.dir, 'out');
    const scope = (files) => {
      writeFileSync(out, '');
      const r = ws.run(script, { FILES: files, GITHUB_OUTPUT: out, PR: '7', GITHUB_REPOSITORY: 'o/r' });
      assert.equal(r.status, 0, r.stdout + r.stderr);
      return readFileSync(out, 'utf8').trim();
    };
    assert.equal(scope('README.md docs/x.md'), 'scripts=false');
    assert.equal(scope('README.md scripts/lib/cli.mjs'), 'scripts=true');
    assert.equal(scope(''), 'scripts=false');
    assert.match(readFileSync(join(ws.dir, 'calls.log'), 'utf8'), /pulls\/7\/files/);
    // The API call failing fails the step (and the job), never a silent pass.
    ws.stub('gh', 'exit 1');
    const r = ws.run(script, { GITHUB_OUTPUT: out, PR: '7', GITHUB_REPOSITORY: 'o/r' });
    assert.notEqual(r.status, 0, 'a failed file listing must fail the gate job');
  } finally { ws.done(); }
});

// ---- repo-settings.yml applies the ruleset -------------------------------------------------------

const settings = wf('repo-settings.yml');
const APPLY = 'Apply .github/rulesets/*.json (gated on REPO_SETTINGS_TOKEN)';

test('repo-settings.yml: re-applies on ruleset changes, with no ${{ }} inside run:', () => {
  assert.match(settings, /paths:[^\n]*'\.github\/rulesets\/\*\*'/);
  for (const body of runBodies(settings)) assert.doesNotMatch(body, /\$\{\{/, 'no ${{ }} inside run:');
  const step = stepRun(settings, APPLY);
  assert.match(step, /\/rulesets/);
});

// curl stub: logs "METHOD URL", records the request body, and answers from $LIST / per method.
const curlStub = [
  'm=GET; url=""; out=""; body=""',
  'while [ $# -gt 0 ]; do case "$1" in -X) m="$2"; shift ;; -o) out="$2"; shift ;; --data-binary|-d) body="$2"; shift ;; http*) url="$1" ;; esac; shift; done',
  'echo "$m $url" >> "$CALLS"',
  'case "$body" in @*) cp "${body#@}" "$RUNNER_TEMP/sent-$m.json" ;; esac',
  'case "$m" in GET) printf "%s" "$LIST" > "$out"; printf 200 ;; PUT) echo "{}" > "$out"; printf 200 ;; POST) echo "{}" > "$out"; printf 201 ;; esac',
].join('\n');

function settingsWorkspace() {
  const ws = workspace();
  mkdirSync(join(ws.dir, '.github'));
  cpSync(join(PLUGIN_ROOT, '.github', 'rulesets'), join(ws.dir, '.github', 'rulesets'), { recursive: true });
  ws.stub('curl', curlStub);
  return ws;
}

test('repo-settings ruleset step: without the token it is a notice and makes no API call', { skip }, () => {
  const ws = settingsWorkspace();
  try {
    const r = ws.run(stepRun(settings, APPLY), { TOKEN: '' });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /::notice::/);
    assert.deepEqual(r.calls, []);
  } finally { ws.done(); }
});

test('repo-settings ruleset step: creates the ruleset when absent, updates it by id when present', { skip }, () => {
  const ws = settingsWorkspace();
  try {
    const script = stepRun(settings, APPLY);
    const env = { TOKEN: 't', GITHUB_REPOSITORY: 'o/r' };
    const created = ws.run(script, { ...env, LIST: JSON.stringify([{ id: 1, name: 'other', source_type: 'Repository' }]) });
    assert.equal(created.status, 0, created.stdout + created.stderr);
    assert.match(created.calls[0], /^GET https:\/\/api\.github\.com\/repos\/o\/r\/rulesets\?/);
    assert.equal(created.calls[1], 'POST https://api.github.com/repos/o/r/rulesets');
    assert.deepEqual(JSON.parse(readFileSync(join(ws.dir, 'sent-POST.json'), 'utf8')), ruleset);

    writeFileSync(join(ws.dir, 'calls.log'), '');
    const updated = ws.run(script, { ...env, LIST: JSON.stringify([{ id: 42, name: 'main', source_type: 'Repository' }]) });
    assert.equal(updated.status, 0, updated.stdout + updated.stderr);
    assert.equal(updated.calls[1], 'PUT https://api.github.com/repos/o/r/rulesets/42');
    assert.deepEqual(JSON.parse(readFileSync(join(ws.dir, 'sent-PUT.json'), 'utf8')), ruleset);

    writeFileSync(join(ws.dir, 'calls.log'), '');
    const twins = [{ id: 5, name: 'main', source_type: 'Repository' }, { id: 6, name: 'main', source_type: 'Repository' }];
    const ambiguous = ws.run(script, { ...env, LIST: JSON.stringify(twins) });
    assert.equal(ambiguous.status, 1, 'two rulesets with one name is an error, not a guess');
    assert.match(ambiguous.stdout, /::error::.*ids 5 6/);
    assert.equal(ambiguous.calls.length, 1, 'nothing is written');
  } finally { ws.done(); }
});

// A required check is matched by name and app. release.yml reports a `gate` job through the same
// app on a tag push or dispatch, so no required check may share a job id with another workflow.
test('ruleset: no required check shares its job id with a job in another workflow', () => {
  const owners = { check: 'check.yml', 'ci-required': 'ci.yml', 'self-gate': 'codeweb-gate.yml' };
  const dir = join(PLUGIN_ROOT, '.github', 'workflows');
  for (const { context } of rule('required_status_checks').parameters.required_status_checks) {
    for (const f of readdirSync(dir).filter((n) => /\.ya?ml$/.test(n) && n !== owners[context])) {
      assert.ok(!jobs(wf(f)).has(context), `${f} also has a job named ${context}`);
    }
  }
});
