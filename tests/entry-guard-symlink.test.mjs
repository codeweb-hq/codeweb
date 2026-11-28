// Every shipped entry point must run when it is launched through a symlinked path (PLG-01, CLI-10).
//
// A guard that compares `resolve(process.argv[1])` with `import.meta.url` breaks on aliased paths:
// `resolve` keeps the symlink and `import.meta.url` is the realpath, so the script exits 0 having
// done nothing. For the MCP server that means a plugin under a symlinked dir (dotfile-managed
// ~/.claude, macOS /tmp) loses every tool with no error. The one symlink-safe check is `sameFile`
// in scripts/lib/cli.mjs; the lint test at the bottom stops a hand-rolled guard from coming back.
//
// Portable construction: link our own temp dir to the checkout instead of relying on the host's
// /tmp being an alias, then launch each entry point through that link.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { symlinkSync, realpathSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { spawnSync } from 'node:child_process';
import { PLUGIN_ROOT, tmpDir, cleanup } from './helpers.mjs';

const INITIALIZE = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'entry-guard-test', version: '0' } } }) + '\n';

function linkedCheckout() {
  const dir = tmpDir('codeweb-entry-link-');
  const link = join(dir, 'codeweb');
  symlinkSync(realpathSync(PLUGIN_ROOT), link, process.platform === 'win32' ? 'junction' : 'dir');
  return { dir, link };
}

function launch(entry, args = [], input = '') {
  return spawnSync(process.execPath, [entry, ...args], {
    cwd: PLUGIN_ROOT, input, encoding: 'utf8', timeout: 60_000, maxBuffer: 1 << 24,
    env: { ...process.env, CODEWEB_BIN: '' }, // the shim must set it itself; never inherit it from the runner
  });
}

function assertInitializeReply(r, label) {
  assert.equal(r.error, undefined, `${label}: ${r.error}`);
  const first = r.stdout.split('\n').find((l) => l.trim());
  assert.ok(first, `${label} printed nothing (exit ${r.status}); the entry guard skipped the server. stderr: ${r.stderr}`);
  const msg = JSON.parse(first);
  assert.equal(msg.id, 1);
  assert.ok(msg.result && msg.result.protocolVersion, `${label}: initialize must return a result, got ${first}`);
}

test('mcp-server.mjs answers initialize when launched through a symlinked checkout (PLG-01)', () => {
  const { dir, link } = linkedCheckout();
  try {
    assertInitializeReply(launch(join(link, 'scripts', 'mcp-server.mjs'), [], INITIALIZE), 'scripts/mcp-server.mjs via symlink');
  } finally { cleanup(dir); }
});

test('bin/codeweb-mcp.mjs answers initialize when launched through a symlinked checkout (PLG-01)', () => {
  const { dir, link } = linkedCheckout();
  try {
    assertInitializeReply(launch(join(link, 'bin', 'codeweb-mcp.mjs'), [], INITIALIZE), 'bin/codeweb-mcp.mjs via symlink');
  } finally { cleanup(dir); }
});

test('doctor.mjs prints its report when launched through a symlinked checkout (CLI-10)', () => {
  const { dir, link } = linkedCheckout();
  try {
    const r = launch(join(link, 'scripts', 'doctor.mjs'), ['--json']);
    assert.equal(r.error, undefined, String(r.error));
    assert.ok(r.stdout.trim(), `doctor printed nothing (exit ${r.status}); the entry guard skipped the command. stderr: ${r.stderr}`);
    const report = JSON.parse(r.stdout);
    assert.equal(typeof report.ok, 'boolean');
  } finally { cleanup(dir); }
});

test('render-acquisition.mjs runs its command when launched through a symlinked checkout', () => {
  const { dir, link } = linkedCheckout();
  try {
    const r = launch(join(link, 'scripts', 'render-acquisition.mjs'));
    assert.match(r.stdout + r.stderr, /usage/, `render-acquisition ran nothing (exit ${r.status}); the entry guard skipped the command`);
  } finally { cleanup(dir); }
});

test('both plugin manifests launch the Node-version guard shim bin/codeweb-mcp.mjs (PLG-01)', () => {
  const claude = JSON.parse(readFileSync(join(PLUGIN_ROOT, '.claude-plugin', 'plugin.json'), 'utf8')).mcpServers.codeweb;
  assert.deepEqual([claude.command, ...claude.args], ['node', '${CLAUDE_PLUGIN_ROOT}/bin/codeweb-mcp.mjs']);
  const codex = JSON.parse(readFileSync(join(PLUGIN_ROOT, 'mcp.json'), 'utf8')).mcpServers.codeweb;
  assert.deepEqual([codex.command, ...codex.args], ['node', '${PLUGIN_ROOT}/bin/codeweb-mcp.mjs']);
});

// Lint: shipped code (scripts/, bin/, hooks/) decides "am I the entry point" only through sameFile.
// Any comparison that touches process.argv[1] or import.meta.url is a hand-rolled guard.
test('no shipped entry guard compares argv[1] or import.meta.url by hand; use sameFile from lib/cli.mjs', () => {
  const files = [];
  const walk = (d) => {
    for (const name of readdirSync(d)) {
      if (name === 'node_modules' || name.startsWith('.')) continue;
      const p = join(d, name);
      if (statSync(p).isDirectory()) walk(p);
      else if (/\.(?:mjs|cjs|js)$/.test(name)) files.push(p);
    }
  };
  for (const d of ['scripts', 'bin', 'hooks']) walk(join(PLUGIN_ROOT, d));
  assert.ok(files.length > 20, `walked ${files.length} files; the lint is not looking where the code is`);
  const offenders = [];
  for (const f of files) {
    readFileSync(f, 'utf8').split('\n').forEach((line, i) => {
      const rest = line.replaceAll('sameFile(process.argv[1], fileURLToPath(import.meta.url))', '');
      if (/argv\[1\]|import\.meta\.(?:url|filename)/.test(rest) && /[!=]==?/.test(rest)) offenders.push(`${relative(PLUGIN_ROOT, f)}:${i + 1}: ${line.trim()}`);
    });
  }
  assert.deepEqual(offenders, [], 'hand-rolled entry guard; use `process.argv[1] && sameFile(process.argv[1], fileURLToPath(import.meta.url))`');
});
