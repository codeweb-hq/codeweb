// T0.3 (OPS-12, UX-03, PRD-06, OPS-24, SEC-09): the MCP-registry publish workflow.
// The workflow itself cannot run here (it needs the GitHub OIDC identity), so these tests run the
// workflow's REAL `run:` blocks, cut out of mcp-registry.yml, under bash with stub `curl`, `npm`,
// `sleep` and `mcp-publisher` binaries. What is tested is the text that ships in the workflow.
//
// Pinned failures this guards against:
// - 0.16.0 (run 37014244555): one npm-propagation 400 from `publish` lost the release; never retried.
// - mcp-publisher was fetched from `releases/latest` and run unverified with `id-token: write`.
// - the "Verify the listing" step passed on the stale io.github.GhostlyGawd entry.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PLUGIN_ROOT } from './helpers.mjs';

const WF = readFileSync(join(PLUGIN_ROOT, '.github', 'workflows', 'mcp-registry.yml'), 'utf8');
const server = JSON.parse(readFileSync(join(PLUGIN_ROOT, 'server.json'), 'utf8'));

// The stubs are POSIX shell scripts and the steps run under bash with jq and sha256sum, as on
// ubuntu-latest. Windows CI legs have none of that, so the behavioral tests skip there.
const tool = (name) => spawnSync('sh', ['-c', `command -v ${name}`]).status === 0;
const canRun = process.platform !== 'win32' && ['bash', 'jq', 'sha256sum', 'tar'].every(tool);
const skip = canRun ? false : 'needs bash, jq, sha256sum and tar (the ubuntu-latest toolset)';

// Cut the literal `run: |` block of the step named `name` out of the workflow text.
function stepRun(name) {
  const lines = WF.split('\n');
  const at = lines.findIndex((l) => l.trim() === `- name: ${name}`);
  assert.ok(at !== -1, `mcp-registry.yml has a step named "${name}"`);
  const stepIndent = lines[at].indexOf('-');
  let i = at + 1;
  for (; i < lines.length; i++) {
    const l = lines[i];
    if (l.trim() && l.search(/\S/) <= stepIndent) break; // next step or next mapping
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

const envValue = (key) => {
  const m = WF.match(new RegExp(`^\\s*${key}:\\s*['"]?([^'"\\s#]+)`, 'm'));
  assert.ok(m, `mcp-registry.yml sets ${key}`);
  return m[1];
};

// A scratch workspace: cwd for the step, a bin/ of stubs prepended to PATH, and a call log.
function workspace() {
  const dir = mkdtempSync(join(tmpdir(), 'codeweb-mcpreg-'));
  const bin = join(dir, 'bin');
  mkdirSync(bin);
  const log = join(dir, 'calls.log');
  writeFileSync(log, '');
  const stub = (name, body, where = bin) => {
    const p = join(where, name);
    writeFileSync(p, `#!/bin/sh\n${body}\n`);
    chmodSync(p, 0o755);
    return p;
  };
  // Every step under test may wait; the stub records the wait instead of taking it.
  stub('sleep', 'echo "sleep $*" >> "$CALLS"');
  copyFileSync(join(PLUGIN_ROOT, 'server.json'), join(dir, 'server.json'));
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
  return { dir, bin, stub, run, done: () => rmSync(dir, { recursive: true, force: true }) };
}

// ---- server.json: the manifest the pinned publisher will accept ---------------------------------

test('server.json: codeweb-hq namespace, live website, and the schema the pinned publisher accepts', () => {
  assert.equal(server.name, 'io.github.codeweb-hq/codeweb');
  assert.match(server.websiteUrl, /^https:\/\/codeweb-hq\.github\.io\/codeweb\//);
  // `mcp-publisher validate` (v1.8.21) rejects the 2025-07-09 schema outright ("schema version
  // 2025-07-09 is not the current version") and accepts this file once the URL is 2025-12-11.
  // Bump the two together: a new publisher pin may demand a newer schema.
  assert.equal(server.$schema, 'https://static.modelcontextprotocol.io/schemas/2025-12-11/server.schema.json');
  assert.equal(server.packages[0].version, server.version, 'the npm package version matches the listing');
});

// ---- OPS-24 / SEC-09: pinned, checksum-verified publisher ---------------------------------------

test('mcp-publisher is a pinned release with a pinned sha256, never releases/latest', () => {
  assert.equal((WF.match(/releases\/latest/g) || []).length, 0, 'no floating "latest" download');
  assert.match(envValue('MCP_PUBLISHER_VERSION'), /^v\d+\.\d+\.\d+$/, 'an exact release tag');
  assert.match(envValue('MCP_PUBLISHER_SHA256'), /^[0-9a-f]{64}$/, 'a full sha256');
  const install = stepRun('Install mcp-publisher');
  assert.match(install, /releases\/download\/\$\{MCP_PUBLISHER_VERSION\}\//);
  assert.match(install, /sha256sum -c/);
  // Verification sits before the first execution of the binary anywhere in the workflow.
  const verifyAt = WF.indexOf('sha256sum -c');
  const firstExec = WF.indexOf('./mcp-publisher');
  assert.ok(verifyAt !== -1 && firstExec !== -1 && verifyAt < firstExec, 'checksum verified before ./mcp-publisher runs');
});

// A fake release tarball holding a `mcp-publisher` that records that it ran.
function fakeTarball(ws) {
  const src = join(ws.dir, 'src');
  mkdirSync(src);
  ws.stub('mcp-publisher', 'echo "mcp-publisher $*" >> "$CALLS"', src);
  const tgz = join(ws.dir, 'fake.tar.gz');
  const r = spawnSync('tar', ['-czf', tgz, '-C', src, 'mcp-publisher']);
  assert.equal(r.status, 0, String(r.stderr));
  rmSync(src, { recursive: true });
  // curl stub: log the URL, write the fake tarball wherever -o points.
  ws.stub('curl', [
    'out=""; url=""',
    'while [ $# -gt 0 ]; do case "$1" in -o) out="$2"; shift ;; http*) url="$1" ;; esac; shift; done',
    'echo "curl $url" >> "$CALLS"',
    `cp "${tgz}" "$out"`,
  ].join('\n'));
  return createHash('sha256').update(readFileSync(tgz)).digest('hex');
}

test('install step: a tarball that does not match the pinned sha256 is never extracted or run', { skip }, () => {
  const ws = workspace();
  try {
    fakeTarball(ws); // bytes differ from the real release, so the pinned hash cannot match
    const r = ws.run(stepRun('Install mcp-publisher'), {
      MCP_PUBLISHER_VERSION: envValue('MCP_PUBLISHER_VERSION'),
      MCP_PUBLISHER_SHA256: envValue('MCP_PUBLISHER_SHA256'),
    });
    assert.notEqual(r.status, 0, 'a checksum mismatch fails the job');
    assert.ok(!existsSync(join(ws.dir, 'mcp-publisher')), 'nothing extracted');
    assert.ok(!r.calls.some((c) => c.startsWith('mcp-publisher')), 'the binary never ran');
    assert.ok(r.calls.includes(
      `curl https://github.com/modelcontextprotocol/registry/releases/download/${envValue('MCP_PUBLISHER_VERSION')}/mcp-publisher_linux_amd64.tar.gz`,
    ), r.calls.join('\n'));
  } finally { ws.done(); }
});

test('install step: a tarball matching the pinned sha256 is extracted and runs', { skip }, () => {
  const ws = workspace();
  try {
    const sha = fakeTarball(ws);
    const r = ws.run(stepRun('Install mcp-publisher'), {
      MCP_PUBLISHER_VERSION: envValue('MCP_PUBLISHER_VERSION'),
      MCP_PUBLISHER_SHA256: sha,
    });
    assert.equal(r.status, 0, r.stderr);
    assert.ok(r.calls.includes('mcp-publisher --version'), r.calls.join('\n'));
  } finally { ws.done(); }
});

// ---- npm propagation: wait for the exact version, and its ownership handshake -------------------

// npm stub: `npm view <spec> version` 404s until the NPM_VISIBLE_AFTER-th call; `mcpName` answers NPM_MCPNAME.
function npmStub(ws) {
  ws.stub('npm', [
    'echo "npm $*" >> "$CALLS"',
    'n=$(cat "$CALLS.npm" 2>/dev/null || echo 0)',
    'case "$3" in',
    '  version) n=$((n+1)); echo $n > "$CALLS.npm"; [ $n -ge "$NPM_VISIBLE_AFTER" ] || exit 1; echo "${2##*@}" ;;',
    '  mcpName) echo "$NPM_MCPNAME" ;;',
    'esac',
  ].join('\n'));
}

test('npm wait: polls for the exact name@version from server.json until npm serves it', { skip }, () => {
  const ws = workspace();
  try {
    npmStub(ws);
    const r = ws.run(stepRun('Wait for the npm version to be visible'), { NPM_VISIBLE_AFTER: '3', NPM_MCPNAME: server.name });
    assert.equal(r.status, 0, r.stderr + r.stdout);
    const spec = `${server.packages[0].identifier}@${server.version}`;
    assert.equal(r.calls.filter((c) => c === `npm view ${spec} version`).length, 3, r.calls.join('\n'));
    assert.equal(r.calls.filter((c) => c.startsWith('sleep')).length, 2, 'waited between polls');
  } finally { ws.done(); }
});

test('npm wait: fails fast when the npm version lacks the mcpName handshake for server.json', { skip }, () => {
  const ws = workspace();
  try {
    npmStub(ws);
    // 0.16.0 shipped mcpName io.github.GhostlyGawd/codeweb; the registry would reject the new name.
    const r = ws.run(stepRun('Wait for the npm version to be visible'), { NPM_VISIBLE_AFTER: '1', NPM_MCPNAME: 'io.github.GhostlyGawd/codeweb' });
    assert.notEqual(r.status, 0);
    assert.match(r.stdout, /::error::.*mcpName/);
  } finally { ws.done(); }
});

// ---- OPS-12 / UX-03 / PRD-06: retry publish 10 times, 30 s apart --------------------------------

// Publisher stub in the workspace: `publish` fails until the PUBLISH_OK_AFTER-th attempt.
function publisherStub(ws) {
  ws.stub('mcp-publisher', [
    'echo "mcp-publisher $*" >> "$CALLS"',
    'if [ "$1" = publish ]; then',
    '  n=$(cat "$CALLS.pub" 2>/dev/null || echo 0); n=$((n+1)); echo $n > "$CALLS.pub"',
    '  [ $n -ge "$PUBLISH_OK_AFTER" ] || { echo "Error: registry validation failed (status: 400)" >&2; exit 1; }',
    'fi',
  ].join('\n'), ws.dir);
}

test('publish step: a transient failure is retried 30 s later and the step succeeds', { skip }, () => {
  const ws = workspace();
  try {
    publisherStub(ws);
    const r = ws.run(stepRun('Publish server.json'), { PUBLISH_OK_AFTER: '4' });
    assert.equal(r.status, 0, r.stderr + r.stdout);
    assert.equal(r.calls.filter((c) => c === 'mcp-publisher publish').length, 4);
    assert.deepEqual(r.calls.filter((c) => c.startsWith('sleep')), ['sleep 30', 'sleep 30', 'sleep 30']);
    // The registry token is short-lived; every attempt logs in again right before publishing.
    r.calls.forEach((c, i) => {
      if (c === 'mcp-publisher publish') assert.equal(r.calls[i - 1], 'mcp-publisher login github-oidc', `attempt at ${i} re-logs in`);
    });
  } finally { ws.done(); }
});

test('publish step: gives up after exactly 10 attempts with 9 waits and fails the job', { skip }, () => {
  const ws = workspace();
  try {
    publisherStub(ws);
    const r = ws.run(stepRun('Publish server.json'), { PUBLISH_OK_AFTER: '999' });
    assert.notEqual(r.status, 0);
    assert.equal(r.calls.filter((c) => c === 'mcp-publisher publish').length, 10);
    assert.equal(r.calls.filter((c) => c === 'sleep 30').length, 9);
    assert.match(r.stdout, /::error::/);
  } finally { ws.done(); }
});

// ---- the post-publish check only passes on the new name at the new version, marked latest -------

const listing = (name, version, isLatest) => ({
  server: { name, version },
  _meta: { 'io.modelcontextprotocol.registry/official': { status: 'active', isLatest } },
});

function verify(body) {
  const ws = workspace();
  try {
    const json = join(ws.dir, 'registry.json');
    writeFileSync(json, JSON.stringify(body));
    ws.stub('curl', `echo "curl $*" >> "$CALLS"\ncat "${json}"`);
    return ws.run(stepRun('Verify the listing'));
  } finally { ws.done(); }
}

test('verify step: fails while the registry only lists the old GhostlyGawd entry (today\'s state)', { skip }, () => {
  const r = verify({ servers: [listing('io.github.GhostlyGawd/codeweb', '0.15.0', true)] });
  assert.notEqual(r.status, 0, 'the stale listing must not satisfy the check');
});

test('verify step: fails when the new name is listed at the version but is not latest', { skip }, () => {
  const r = verify({ servers: [listing(server.name, server.version, false)] });
  assert.notEqual(r.status, 0);
});

test('verify step: passes when the registry marks server.json name@version as latest', { skip }, () => {
  const r = verify({ servers: [listing('io.github.GhostlyGawd/codeweb', '0.15.0', true), listing(server.name, server.version, true)] });
  assert.equal(r.status, 0, r.stderr + r.stdout);
});
