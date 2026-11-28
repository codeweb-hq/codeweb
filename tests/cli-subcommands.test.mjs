// T7.1: the `codeweb` bin is the whole front door for npm users (CLI-06, CLI-07, CLI-08, CLI-19,
// CLI-20). Every documented tool is a subcommand, `--version`/`help` answer, usage lines name the
// command the user typed, positional grammar is one rule, and non-graph JSON is refused.

import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { readFileSync, writeFileSync, mkdirSync, readdirSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { PLUGIN_ROOT, runNode, runNodeAsync, script, tmpDir, cleanup, writeTree } from './helpers.mjs';

const BIN = join(PLUGIN_ROOT, 'bin', 'codeweb.mjs');
const MCP_BIN = join(PLUGIN_ROOT, 'bin', 'codeweb-mcp.mjs');
const VERSION = JSON.parse(readFileSync(join(PLUGIN_ROOT, 'package.json'), 'utf8')).version;

// The documented tools, by the name a user types after `codeweb`.
const SUBCOMMANDS = [
  'setup', 'doctor', 'review', 'gate', 'query', 'explain', 'find', 'context-pack', 'diff', 'refresh',
  'brief', 'stats', 'optimize', 'deadcode', 'hotspots', 'risk', 'campaign', 'reading-order',
  'break-cycles', 'simulate-edit', 'codemod', 'find-similar', 'placement', 'fitness', 'annotate',
  'coverage', 'trend', 'serve', 'mcp',
];

const GRAPH = {
  meta: { target: 'fixture' },
  domains: [], overlaps: [],
  nodes: [
    { id: 'src/a.js:parseArgs', label: 'parseArgs', kind: 'function', file: 'src/a.js', line: 1, loc: 2 },
    { id: 'src/a.js:alpha', label: 'alpha', kind: 'function', file: 'src/a.js', line: 4, loc: 2 },
  ],
  edges: [],
};

function mappedRepo() {
  const repo = tmpDir('codeweb-sub-');
  mkdirSync(join(repo, '.codeweb'), { recursive: true });
  writeFileSync(join(repo, '.codeweb', 'graph.json'), JSON.stringify(GRAPH));
  return repo;
}

test('CLI-07: --version, -v and version print the package version and exit 0', () => {
  for (const arg of ['--version', '-v', 'version']) {
    const r = runNode(BIN, [arg]);
    assert.equal(r.status, 0, `codeweb ${arg} exits 0 (got ${r.status}: ${r.stderr.slice(0, 200)})`);
    assert.equal(r.stdout.trim(), VERSION, `codeweb ${arg} prints only the version`);
  }
});

test('CLI-06/07: codeweb help and codeweb --help list every subcommand and exit 0', () => {
  for (const arg of ['help', '--help', '-h']) {
    const r = runNode(BIN, [arg]);
    assert.equal(r.status, 0, `codeweb ${arg} exits 0 (got ${r.status}: ${r.stderr.slice(0, 200)})`);
    assert.match(r.stdout, /^usage: codeweb \[<SRC>\]/m, `codeweb ${arg} shows how to map`);
    for (const name of SUBCOMMANDS) {
      assert.match(r.stdout, new RegExp(`^  ${name} `, 'm'), `codeweb ${arg} lists ${name}`);
    }
  }
});

test('CLI-06/08: codeweb <subcommand> --help reaches the tool and names the real subcommand', async () => {
  const results = await Promise.all(SUBCOMMANDS.map((name) => runNodeAsync(BIN, [name, '--help'])));
  for (const [i, name] of SUBCOMMANDS.entries()) {
    const r = results[i];
    assert.equal(r.status, 0, `codeweb ${name} --help exits 0 (got ${r.status}: ${r.stderr.slice(0, 200)})`);
    assert.match(r.stdout.split('\n')[0], new RegExp(`^usage: codeweb ${name}( |$)`), `codeweb ${name} --help first line: ${r.stdout.split('\n')[0]}`);
  }
});

test('CLI-06: codeweb help <subcommand> prints that subcommand\'s usage', () => {
  const r = runNode(BIN, ['help', 'explain']);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /^usage: codeweb explain /);
  const bad = runNode(BIN, ['help', 'explian']);
  assert.equal(bad.status, 2);
  assert.match(bad.stderr, /unknown command: explian \(did you mean explain\?\)/);
});

test('CLI-08: usage errors without --help also name the real subcommand', () => {
  const gate = runNode(BIN, ['gate']);
  assert.equal(gate.status, 2);
  assert.match(gate.stderr, /^usage: codeweb gate --base <ref>/m);
  const review = runNode(BIN, ['review']);
  assert.equal(review.status, 2);
  assert.match(review.stderr, /^usage: codeweb review /m);
  assert.doesNotMatch(gate.stderr + review.stderr, /\.mjs/, 'no script file name the user cannot run');
});

test('CLI-06: codeweb stats and codeweb explain answer from a mapped repo', () => {
  const repo = mappedRepo();
  try {
    const stats = runNode(BIN, ['stats'], { cwd: repo, env: { CODEWEB_WS: '' } });
    assert.equal(stats.status, 0, stats.stderr);
    assert.match(stats.stdout, /codeweb activity|no activity recorded yet/);
    const explain = runNode(BIN, ['explain', 'alpha'], { cwd: repo, env: { CODEWEB_WS: '' } });
    assert.equal(explain.status, 0, explain.stderr);
    assert.match(explain.stdout, /alpha/);
  } finally { cleanup(repo); }
});

test('CLI-06: a directory named like a subcommand stays mappable with ./<name>, and the bare name says how', () => {
  const dir = tmpDir('codeweb-sub-dir-');
  try {
    writeTree(dir, { 'stats/a.js': 'export function alpha() { return 1; }\n' });
    const bare = runNode(BIN, ['stats', '--help'], { cwd: dir });
    assert.match(bare.stderr, /"stats" is a codeweb command; to map the directory, run: codeweb \.\/stats/);
    const explicit = runNode(BIN, ['./stats', '--out-dir', join(dir, 'ws'), '--json'], { cwd: dir });
    assert.equal(explicit.status, 0, explicit.stderr.slice(-400));
  } finally { cleanup(dir); }
});

test('CLI-19: non-graph JSON is refused with exit 2 instead of confident empties', () => {
  const dir = tmpDir('codeweb-notgraph-');
  try {
    const notGraph = join(dir, 'notgraph.json');
    writeFileSync(notGraph, '{}');
    const pkg = join(dir, 'package.json');
    writeFileSync(pkg, JSON.stringify({ name: 'x', version: '1.0.0' }));
    for (const s of ['stats.mjs', 'brief.mjs', 'optimize.mjs', 'hotspots.mjs', 'deadcode.mjs']) {
      for (const p of [notGraph, pkg]) {
        const r = runNode(script(s), [p]);
        assert.equal(r.status, 2, `${s} ${p} exits 2 (got ${r.status}: ${r.stdout.slice(0, 120)})`);
        assert.match(r.stderr, /not a codeweb graph: .* \(expected nodes, edges and meta\)/, `${s} names the problem`);
      }
    }
  } finally { cleanup(dir); }
});

test('CLI-20: find walks up to the map when its first word is not a graph, like explain', () => {
  const repo = mappedRepo();
  try {
    const r = runNode(script('find.mjs'), ['parse', 'args'], { cwd: repo, env: { CODEWEB_WS: '' } });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /parseArgs/);
    const explicit = runNode(script('find.mjs'), [join(repo, '.codeweb', 'graph.json'), 'parse', 'args']);
    assert.equal(explicit.status, 0, explicit.stderr);
    assert.match(explicit.stdout, /parseArgs/);
  } finally { cleanup(repo); }
});

test('CLI-20: extra positionals are rejected with exit 2, never silently ignored', () => {
  const repo = mappedRepo();
  const graph = join(repo, '.codeweb', 'graph.json');
  try {
    const cases = [
      ['run.mjs', ['.', '/nonexistent']],
      ['explain.mjs', [graph, 'alpha', 'beta']],
      ['explain.mjs', ['alpha', 'beta']],
      ['context-pack.mjs', [graph, 'alpha', 'beta']],
      ['stats.mjs', [graph, 'extra']],
      ['query.mjs', [graph, 'extra', '--cycles']],
      ['hotspots.mjs', [graph, 'extra']],
      ['diff.mjs', [graph, graph, 'extra']],
      ['serve.mjs', ['a', 'b']],
    ];
    for (const [s, args] of cases) {
      const r = runNode(script(s), args, { cwd: repo, env: { CODEWEB_WS: '' } });
      assert.equal(r.status, 2, `${s} ${args.join(' ')} exits 2 (got ${r.status}: ${r.stderr.slice(0, 160)})`);
      assert.match(r.stderr, /unexpected argument/, `${s} names the extra argument`);
    }
  } finally { cleanup(repo); }
});

// The MCP bin used to ignore every argument and wait on stdin, so `codeweb-mcp --help` in a
// terminal hung. Spawn with stdin left open: the answer must come back without it closing.
function runWithOpenStdin(entry, args) {
  return new Promise((resolveRun) => {
    const child = spawn(process.execPath, [entry, ...args], { stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env, CODEWEB_BIN: '' } });
    let stdout = '', stderr = '';
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });
    const timer = setTimeout(() => { child.kill(); resolveRun({ status: 'timeout', stdout, stderr }); }, 10_000);
    child.on('exit', (status) => { clearTimeout(timer); child.stdin.destroy(); resolveRun({ status, stdout, stderr }); });
  });
}

test('codeweb-mcp --help and --version print and exit 0 while stdin stays open', async () => {
  const help = await runWithOpenStdin(MCP_BIN, ['--help']);
  assert.equal(help.status, 0, `codeweb-mcp --help: ${help.status} ${help.stderr}`);
  assert.match(help.stdout, /^usage: codeweb-mcp/);
  const version = await runWithOpenStdin(MCP_BIN, ['--version']);
  assert.equal(version.status, 0, `codeweb-mcp --version: ${version.status} ${version.stderr}`);
  assert.equal(version.stdout.trim(), VERSION);
  const viaCodeweb = await runWithOpenStdin(BIN, ['mcp', '--help']);
  assert.equal(viaCodeweb.status, 0, `codeweb mcp --help: ${viaCodeweb.status} ${viaCodeweb.stderr}`);
  assert.match(viaCodeweb.stdout, /^usage: codeweb mcp/);
});

// CLI-06: what the CLI prints must be runnable from an npm install, where scripts/ is buried in
// the npx cache. Shipped runtime files may not tell users to run `node scripts/X.mjs`.
test('CLI-06: shipped CLI output never tells the user to run a scripts/ file', () => {
  const pkg = JSON.parse(readFileSync(join(PLUGIN_ROOT, 'package.json'), 'utf8'));
  const excluded = new Set(pkg.files.filter((f) => f.startsWith('!scripts/') && f.endsWith('.mjs')).map((f) => f.slice(1)));
  const files = [];
  for (const dir of ['scripts', 'scripts/lib', 'hooks']) {
    for (const name of readdirSync(join(PLUGIN_ROOT, dir))) {
      const rel = `${dir}/${name}`;
      if (name.endsWith('.mjs') && !excluded.has(rel)) files.push(rel);
    }
  }
  assert.ok(files.length > 50, `scanned ${files.length} files`);
  const offenders = [];
  for (const rel of files) {
    readFileSync(join(PLUGIN_ROOT, rel), 'utf8').split('\n').forEach((line, i) => {
      if (/^\s*(?:\/\/|\*|\/\*)/.test(line)) return;
      if (/\bnode scripts\/|(?:receipt|re-run|run|or):? scripts\/[\w-]+\.mjs/.test(line)) offenders.push(`${rel}:${i + 1}: ${line.trim().slice(0, 140)}`);
    });
  }
  assert.deepEqual(offenders, [], 'say `codeweb <command>` instead of a scripts/ path');
});

test('the dispatch table and this spec list the same subcommands', async () => {
  const { SUBCOMMANDS: table } = await import('../scripts/lib/commands.mjs');
  assert.deepEqual(table.map((c) => c.name), SUBCOMMANDS);
});
