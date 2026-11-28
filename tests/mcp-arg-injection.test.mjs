// MCP-01 / SEC-04 (P0): no value an MCP caller sends may become a child-process CLI flag.
// The server used to push the raw `graph` string as the child's first argv token, so
// codeweb_codemod {graph:"--write"} turned the "read-only" planner into a source rewrite, and
// {graph:"--cache=<path>"} / {graph:"--html=<path>"} wrote files anywhere. The class fix: path
// positionals are resolved to absolute paths, every positional rides after `--`, and parseArgs
// stops flag parsing at `--`. Defense in depth: children run with CODEWEB_MCP=1 and codemod
// refuses --write under it.
//
// Fixture: a git repo with identical sumList bodies in src/a.js and src/b.js (the MCP-01 PoC),
// mapped and COMMITTED (including .codeweb/), with the server's cwd inside it so any relative
// path a bug resolves lands in the fixture and shows up in `git status`.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpDir, cleanup, script, writeTree, runNode, fixtureGitIdentity } from './helpers.mjs';
import * as server from '../scripts/mcp-server.mjs';
import { createWorkspaceQueue } from '../scripts/lib/mcp-queue.mjs';

const { TOOLS, childArgv } = server;

const SRC = {
  'src/a.js': 'export function sumList(xs) {\n  let s = 0;\n  for (const x of xs) s += x;\n  return s;\n}\nexport function runA(xs) { return sumList(xs); }\n',
  'src/b.js': 'export function sumList(xs) {\n  let s = 0;\n  for (const x of xs) s += x;\n  return s;\n}\nexport function runB(xs) { return sumList(xs); }\n',
};

let REPO, OUTSIDE, GP;
const git = (...a) => spawnSync('git', a, { cwd: REPO, encoding: 'utf8' });
before(() => {
  REPO = tmpDir('codeweb-arginj-');
  OUTSIDE = tmpDir('codeweb-arginj-outside-');
  writeTree(REPO, SRC);
  const id = fixtureGitIdentity();
  git('init', '-q');
  git('config', 'user.name', id.name);
  git('config', 'user.email', id.email);
  git('config', 'commit.gpgsign', 'false');
  const m = runNode(script('run.mjs'), [REPO, '--out-dir', join(REPO, '.codeweb')]);
  assert.equal(m.status, 0, `fixture map failed: ${m.stderr}`);
  GP = join(REPO, '.codeweb', 'graph.json');
  git('add', '-A');
  const c = git('commit', '-q', '--no-verify', '-m', 'fixture');
  assert.equal(c.status, 0, `fixture commit failed: ${c.stderr}`);
});
after(() => { cleanup(REPO); cleanup(OUTSIDE); });

const porcelain = () => git('status', '--porcelain', '--untracked-files=all').stdout.trim();

function rpc(calls, env = {}) {
  const msgs = [{ jsonrpc: '2.0', id: 0, method: 'initialize', params: {} },
    ...calls.map((c, i) => ({ jsonrpc: '2.0', id: i + 1, method: 'tools/call', params: { name: c.name, arguments: c.args } }))];
  const r = spawnSync(process.execPath, [script('mcp-server.mjs')], {
    cwd: REPO, encoding: 'utf8', maxBuffer: 1 << 28, timeout: 240_000,
    env: { ...process.env, CODEWEB_NO_AUTOREFRESH: '1', ...env },
    input: msgs.map((m) => JSON.stringify(m)).join('\n') + '\n',
  });
  const byId = new Map((r.stdout || '').split('\n').filter(Boolean).map((l) => JSON.parse(l)).map((m) => [m.id, m]));
  return calls.map((c, i) => ({ ...c, res: byId.get(i + 1) }));
}

// Minimal valid arguments per tool so each call reaches its spawn path (not a schema refusal).
const BASE = {
  symbol: 'sumList', query: 'sum list', calls: 'src/a.js:sumList', changed: 'src/a.js',
  merge: 'src/a.js:sumList,src/b.js:sumList',
};
const baseArgs = (t) => {
  const a = Object.fromEntries(t.need.map((k) => [k, BASE[k]]));
  if (t.name === 'codeweb_find_similar') a.signature = 'function sumList(xs)';
  if (t.name === 'codeweb_annotate') a.list = true;
  if (t.name === 'codeweb_simulate') a.delete = 'src/b.js:sumList';
  return a;
};
const text = (r) => (r.res?.result?.content || []).map((c) => c.text).join('\n') + (r.res?.error ? JSON.stringify(r.res.error) : '');
const looksLikeFlagParse = (s) => /(^|\n)usage: |unknown flag:|needs a value|is a switch/.test(s);

test('MCP-01: graph set to a flag-shaped string never becomes a flag, for every graph-taking tool', () => {
  const cache = join(OUTSIDE, 'cache.json'), html = join(OUTSIDE, 'report.html');
  const injected = ['--write', '--help', `--cache=${cache}`, `--html=${html}`];
  const calls = [];
  for (const t of TOOLS.filter((t) => !t.graphless)) for (const g of injected) calls.push({ name: t.name, args: { ...baseArgs(t), graph: g } });
  // the graphless tools' path arguments get the same treatment
  for (const g of injected) {
    calls.push({ name: 'codeweb_diff', args: { before: g, after: GP } });
    calls.push({ name: 'codeweb_diff', args: { before: GP, after: g } });
    calls.push({ name: 'codeweb_map', args: { target: g } });
  }
  const srcBefore = Object.fromEntries(Object.keys(SRC).map((f) => [f, readFileSync(join(REPO, f), 'utf8')]));
  const results = rpc(calls);
  for (const [f, body] of Object.entries(srcBefore)) assert.equal(readFileSync(join(REPO, f), 'utf8'), body, `${f} byte-identical`);
  assert.equal(existsSync(cache), false, '--cache= never wrote outside the repo');
  assert.equal(existsSync(html), false, '--html= never wrote outside the repo');
  assert.equal(porcelain(), '', 'fixture git status stays clean (no source edit, no stray stats.json/annotations.json)');
  for (const r of results) {
    const where = `${r.name} ${JSON.stringify(r.args)}`;
    assert.ok(r.res, `${where}: answered`);
    assert.equal(r.res.result?.isError, true, `${where}: must be isError (a path that does not exist), got: ${text(r).slice(0, 300)}`);
    assert.ok(!looksLikeFlagParse(text(r)), `${where}: the value was parsed as a flag: ${text(r).slice(0, 300)}`);
  }
});

test('MCP-01: symbol/query and every other string argument set to flag-shaped strings are literal values', () => {
  const PATHS = new Set(['graph', 'target', 'out']); // graph/target covered above; out is T1.3 confinement
  const calls = [];
  for (const t of TOOLS.filter((t) => !t.map)) {
    const strArgs = [...t.need, ...(t.opt || [])].filter((k) => !PATHS.has(k) && typeof BASE[k] === 'string' || ['signature', 'suppress', 'note', 'into', 'delete', 'value', 'rules', 'before'].includes(k));
    for (const k of new Set(strArgs)) {
      for (const v of ['--help', '--write', `--html=${join(OUTSIDE, 'x.html')}`]) {
        const args = { ...baseArgs(t), [k]: v };
        if (t.name === 'codeweb_annotate' && k === 'suppress') delete args.list;
        if (t.name === 'codeweb_annotate' && k === 'note') { delete args.list; args.suppress = 'deadbeef'; }
        if (t.name === 'codeweb_reading_order' && k === 'value') args.scope = 'symbol';
        if (t.name === 'codeweb_simulate' && k === 'into') { delete args.delete; args.merge = BASE.merge; }
        if (t.name === 'codeweb_codemod' && k === 'into') { /* merge already set */ }
        if (t.name !== 'codeweb_diff') args.graph = GP;
        calls.push({ name: t.name, args });
      }
    }
  }
  const results = rpc(calls);
  for (const r of results) {
    const where = `${r.name} ${JSON.stringify(r.args)}`;
    assert.ok(r.res, `${where}: answered`);
    assert.ok(!looksLikeFlagParse(text(r)), `${where}: the value was parsed as a flag: ${text(r).slice(0, 300)}`);
  }
  // explain/context/find: the literal value reaches the symbol/query lookup
  const lit = rpc([
    { name: 'codeweb_explain', args: { graph: GP, symbol: '--help' } },
    { name: 'codeweb_context', args: { graph: GP, symbol: '--help' } },
    { name: 'codeweb_find', args: { graph: GP, query: '--help' } },
  ]);
  for (const r of lit) assert.match(text(r), /"(symbol|query)":"--help"/, `${r.name}: --help is looked up literally: ${text(r).slice(0, 300)}`);
  for (const f of Object.keys(SRC)) assert.equal(readFileSync(join(REPO, f), 'utf8'), SRC[f], `${f} byte-identical`);
  assert.equal(existsSync(join(OUTSIDE, 'x.html')), false);
  // the only permitted change is codeweb's own receipt (.codeweb/stats.json) from real queries
  const outsideWs = porcelain().split('\n').filter(Boolean).filter((l) => !/ \.codeweb\//.test(l));
  assert.deepEqual(outsideWs, [], 'nothing outside .codeweb/ changed');
});

test('MCP-01: every child argv the server builds puts positionals after `--`, with an absolute graph path', () => {
  // explain/context/find answer from in-process fast paths, so the black-box test above cannot
  // always reach their child argv. Pin the one builder every spawn goes through instead.
  assert.equal(typeof childArgv, 'function', 'mcp-server exports childArgv (the one spawn-argv builder)');
  const V = '--help';
  for (const t of TOOLS.filter((t) => !t.graphless)) {
    const args = { ...baseArgs(t) };
    for (const k of ['symbol', 'query']) if (k in args) args[k] = V;
    for (const graph of ['--write', 'rel/graph.json']) {
      const argv = childArgv(t, args, graph);
      const sep = argv.indexOf('--');
      assert.ok(sep >= 0, `${t.name}: argv has an end-of-options marker: ${JSON.stringify(argv)}`);
      const pos = argv.slice(sep + 1);
      if (t.dirFromGraph) assert.equal(argv[argv.indexOf('--dir') + 1], join(process.cwd(), graph, '..'), `${t.name}: --dir is absolute`); // cwd-ok: in-process, childArgv resolves against this process's cwd
      else assert.equal(pos[0], join(process.cwd(), graph), `${t.name}: graph is the first positional, absolute`); // cwd-ok: same
      if ('symbol' in args || 'query' in args) {
        if (['codeweb_explain', 'codeweb_context', 'codeweb_find'].includes(t.name)) assert.deepEqual(pos.slice(1), [V], `${t.name}: symbol/query is a positional after --`);
        else assert.equal(argv[argv.indexOf(V) - 1].startsWith('--'), true, `${t.name}: symbol is a flag VALUE, never a bare token`);
      }
      assert.ok(argv.slice(0, sep).includes('--json'), `${t.name}: --json precedes --`);
    }
  }
  // run the spawned children with exactly that argv: the symbol/query reaches the lookup literally
  for (const n of ['codeweb_explain', 'codeweb_context', 'codeweb_find']) {
    const t = TOOLS.find((x) => x.name === n);
    const r = runNode(t.bin, childArgv(t, { ...baseArgs(t), symbol: V, query: V }, GP), { cwd: REPO, env: { CODEWEB_MCP: '1' } });
    assert.doesNotMatch(r.stdout + r.stderr, /(^|\n)usage: |unknown flag:/, `${n}: child parsed the value as a flag`);
    assert.match(r.stdout, /"(symbol|query)":"--help"/, `${n}: child looked up "--help" literally: ${r.stdout.slice(0, 200)}${r.stderr.slice(0, 200)}`);
  }
  // evidence modes go through the same builder
  const ctx = childArgv(TOOLS.find((t) => t.name === 'codeweb_context'), { symbol: V, captureEvidence: true, task: 't1' }, '--write', { evidence: ['--capture-evidence', '--task', 't1'] });
  assert.deepEqual(ctx.slice(ctx.indexOf('--') + 1), [join(process.cwd(), '--write'), V]); // cwd-ok: same
});

test('SEC-04 defense in depth: codemod refuses --write when CODEWEB_MCP=1', () => {
  const scratch = tmpDir('codeweb-arginj-cm-');
  try {
    writeTree(scratch, SRC);
    const m = runNode(script('run.mjs'), [scratch, '--out-dir', join(scratch, '.codeweb')]);
    assert.equal(m.status, 0, m.stderr);
    const r = runNode(script('codemod.mjs'), [join(scratch, '.codeweb', 'graph.json'), '--merge', BASE.merge, '--write', '--json'], { env: { CODEWEB_MCP: '1' } });
    assert.equal(r.status, 2, `refused with a usage exit: ${r.stdout}${r.stderr}`);
    assert.match(r.stderr, /--write is not available through MCP/);
    for (const f of Object.keys(SRC)) assert.equal(readFileSync(join(scratch, f), 'utf8'), SRC[f], `${f} untouched`);
  } finally { cleanup(scratch); }
});

test('SEC-04 defense in depth: the MCP queue runs every child with CODEWEB_MCP=1', async () => {
  const dir = tmpDir('codeweb-arginj-env-');
  try {
    const probe = join(dir, 'probe.mjs');
    writeFileSync(probe, 'process.stdout.write(String(process.env.CODEWEB_MCP));\n');
    const q = createWorkspaceQueue({ trace: () => {}, begin: () => {}, end: () => {} });
    const out = await new Promise((res) => q.enqueueChild(1, { kind: 'reader', key: dir, tool: 't', bin: probe, argv: [], stdio: ['ignore', 'pipe', 'pipe'], timeoutMs: 10_000, onSettle: ({ out }) => res(out) }));
    assert.equal(out, '1');
  } finally { cleanup(dir); }
});
