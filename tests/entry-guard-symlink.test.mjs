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
import { PLUGIN_ROOT, tmpDir, cleanup, writeTree, runNode, script, stampGraph } from './helpers.mjs';
import { mkdirSync, writeFileSync, existsSync } from 'node:fs';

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

// T7.1: every entry point a host launches, not only the MCP server and doctor. Claude Code runs
// each hooks.json command through a shell with CLAUDE_PLUGIN_ROOT set; npm runs each bin. Through
// a symlinked checkout, each one must do its job rather than exit 0 having skipped its main path.
function mappedFixture() {
  const repo = tmpDir('codeweb-entry-hooks-');
  writeTree(repo, {
    'core/util.js': 'export function used() {\n  return 1;\n}\n',
    'app/main.js': 'import { used } from "../core/util.js";\nexport function go() {\n  return used();\n}\n',
  });
  const ws = join(repo, '.codeweb');
  mkdirSync(ws, { recursive: true });
  const r = runNode(script('extract-symbols.mjs'), [repo, '--no-ctags', '--out', join(ws, 'fragment.json')]);
  assert.equal(r.status, 0, r.stderr);
  const frag = JSON.parse(readFileSync(join(ws, 'fragment.json'), 'utf8'));
  writeFileSync(join(ws, 'graph.json'), JSON.stringify({ ...frag, domains: [], overlaps: [] }));
  stampGraph(join(ws, 'graph.json')); // SEC-02: hooks serve only a graph this machine vouched for
  return repo;
}

test('every hooks.json command runs its handler when launched through a symlinked checkout', () => {
  const config = JSON.parse(readFileSync(join(PLUGIN_ROOT, 'hooks', 'hooks.json'), 'utf8'));
  const commands = Object.entries(config.hooks).flatMap(([event, groups]) =>
    groups.flatMap((g) => g.hooks.map((h) => ({ event, command: h.command }))));
  assert.equal(commands.length, 3, 'one handler per event; a new hook needs a case below');
  const { dir, link } = linkedCheckout();
  const repo = mappedFixture();
  try {
    const edited = join(repo, 'core', 'util.js');
    const payloads = {
      SessionStart: { hook_event_name: 'SessionStart', source: 'startup', cwd: repo },
      PreToolUse: { hook_event_name: 'PreToolUse', tool_name: 'Edit', cwd: repo, tool_input: { file_path: edited } },
      PostToolUse: { hook_event_name: 'PostToolUse', tool_name: 'Edit', cwd: repo, tool_input: { file_path: edited } },
    };
    for (const { event, command } of commands) {
      assert.ok(command.includes('${CLAUDE_PLUGIN_ROOT}'), `${event} command resolves from the plugin root`);
      const r = spawnSync(command.replaceAll('${CLAUDE_PLUGIN_ROOT}', link), {
        shell: true, cwd: repo, input: JSON.stringify(payloads[event]), encoding: 'utf8', timeout: 60_000,
        env: { ...process.env, CLAUDE_PLUGIN_ROOT: link, CODEWEB_WS: '', CODEWEB_NO_STATS: '' },
      });
      assert.equal(r.error, undefined, `${event}: ${r.error}`);
      assert.equal(r.status, 0, `${event} hook exit ${r.status}: ${r.stderr}`);
      if (event === 'PostToolUse') {
        // A clean edit prints nothing by design; the handler ran if it counted the check.
        const stats = JSON.parse(readFileSync(join(repo, '.codeweb', 'stats.json'), 'utf8'));
        const counted = Object.values(stats.months || {}).reduce((n, m) => n + (m.postEditChecks || 0), 0);
        assert.ok(counted >= 1, `PostToolUse handler skipped its main path (stats: ${JSON.stringify(stats)})`);
      } else {
        const first = r.stdout.split('\n').find((l) => l.trim());
        assert.ok(first, `${event} hook printed nothing (exit ${r.status}); the entry guard skipped the handler. stderr: ${r.stderr}`);
        assert.equal(JSON.parse(first).hookSpecificOutput.hookEventName, event);
      }
    }
  } finally { cleanup(dir); cleanup(repo); }
});

test('every package.json bin answers --help when launched through a symlinked checkout', () => {
  const pkg = JSON.parse(readFileSync(join(PLUGIN_ROOT, 'package.json'), 'utf8'));
  const bins = Object.entries(pkg.bin);
  assert.ok(bins.length >= 4, `found ${bins.length} bins`);
  const { dir, link } = linkedCheckout();
  try {
    for (const [name, rel] of bins) {
      const r = launch(join(link, rel), ['--help']);
      assert.equal(r.error, undefined, `${name}: ${r.error}`);
      assert.equal(r.status, 0, `${name} --help exit ${r.status}: ${r.stderr}`);
      assert.match(r.stdout, new RegExp(`^usage: ${name}( |$)`, 'm'), `${name} --help prints its own usage line; got: ${r.stdout.slice(0, 200)}`);
    }
  } finally { cleanup(dir); }
});

// T6.1 verifier: the line rule above misses `argv.at(1)`, a guard split across lines, and
// `Object.is(...)`. File rule: a shipped file that reads argv[1] (any spelling) AND
// import.meta.url/filename/dirname must contain the canonical sameFile call.
const READS_ARGV1 = /argv\s*(?:\?\.\s*)?\[\s*1\s*\]|argv\s*(?:\?\.\s*)?\.\s*at\s*\(\s*1\s*\)|\[\s*,\s*[\w$]+[^\]]*\]\s*=\s*process\.argv\b/;
const READS_META = /import\.meta\.(?:url|filename|dirname)\b/;
const CANONICAL_GUARD = 'sameFile(process.argv[1], fileURLToPath(import.meta.url))';
const handRolledGuard = (src) => READS_ARGV1.test(src) && READS_META.test(src) && !src.includes(CANONICAL_GUARD);

test('the file-level entry-guard rule catches the spellings the line rule misses', () => {
  const planted = [
    "if (resolve(process.argv.at(1)) === fileURLToPath(import.meta.url)) main();",
    "const self = fileURLToPath(import.meta.url);\nconst invoked = resolve(\n  process.argv[1]\n);\nif (invoked\n  === self) main();",
    "if (Object.is(process.argv[1], fileURLToPath(import.meta.url))) main();",
    "const [, entry] = process.argv;\nif (entry && pathToFileURL(entry).href == import.meta.url) main();",
    "if (process.argv?.[1] && realpathSync(process.argv?.[1]).startsWith(import.meta.dirname)) main();",
  ];
  for (const src of planted) assert.ok(handRolledGuard(src), `rule misses:\n${src}`);
  assert.ok(!handRolledGuard(`if (process.argv[1] && ${CANONICAL_GUARD}) main();`), 'the canonical guard passes');
  assert.ok(!handRolledGuard('const HERE = dirname(fileURLToPath(import.meta.url));'), 'reading only import.meta.url is not a guard');
});

test('no shipped file that reads argv[1] and import.meta decides entry without the canonical sameFile call', () => {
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
  assert.ok(files.length > 20, `walked ${files.length} files`);
  const offenders = files.filter((f) => handRolledGuard(readFileSync(f, 'utf8'))).map((f) => relative(PLUGIN_ROOT, f));
  assert.deepEqual(offenders, [], `hand-rolled entry guard; use \`process.argv[1] && ${CANONICAL_GUARD}\``);
});
