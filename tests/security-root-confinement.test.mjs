// MCP-06 / SEC-01 (P1): a graph.json is DATA. A cloned repo can commit .codeweb/graph.json, and
// its meta.root and node.file used to steer every body read: {"meta":{"root":"/"}} with a node
// at "etc/hosts" made codeweb_context paste /etc/hosts into the agent's context, and a node at
// "../../outside.txt" escaped a legitimate root the same way. The trusted root is now derived
// from where the graph sits (<dir>/.codeweb/graph.json maps <dir>); meta.root is accepted only
// inside it, and every body read goes through confinedRead (no `..`, no symlink traversal).
//
// MCP-09 / SEC-11 (P2): MCP path arguments (graph, rules, before, after, target, out) read and
// wrote anywhere on disk. They must now resolve inside an allowed root: the client's roots, else
// the server cwd, plus CODEWEB_ALLOW_PATHS.
//
// MCP-05 (P1): stats.json was written beside any graph path, over unparseable files. It is now
// written only beside a graph.json inside a .codeweb workspace, never over a file it can't parse.
//
// Fixture: the "secret" lives in OUTSIDE (a sibling temp dir standing in for ~/.ssh or /etc).
// Every assertion is "the secret's bytes never reach the output", plus the documented shape.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { join, dirname, relative, delimiter } from 'node:path';
import { existsSync, readFileSync, writeFileSync, mkdirSync, symlinkSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpDir, cleanup, script, writeTree, runNode, stampGraph } from './helpers.mjs';

const SECRET = 'SECRET_TOKEN_9f3c';
// A caller whose call-site line destructures the secret field: if the explain card's reliance
// reader can see this file, the field name lands in callersRelyOn and the summary.
const SECRET_CALLER = `export function leak() {\n  const { ${SECRET} } = loadConfig();\n  return 1;\n}\n`;
const SECRET_BODY = `export function loadConfig() {\n  return "${SECRET}";\n}\n`;

let REPO, OUTSIDE;
before(() => {
  REPO = realpathSync.native(tmpDir('codeweb-confine-'));
  OUTSIDE = realpathSync.native(tmpDir('codeweb-confine-outside-'));
  writeTree(OUTSIDE, { 'secret.js': SECRET_BODY, 'caller.js': SECRET_CALLER, 'hosts': `${SECRET} 127.0.0.1\n`, 'rules.json': `{"${SECRET}": 1}` });
});
after(() => { cleanup(REPO); cleanup(OUTSIDE); });

const node = (id, file, label, line = 1, loc = 3, extra = {}) => ({ id, label, kind: 'function', file, line, loc, domain: 'core', exports: true, ...extra });

// A repo whose committed .codeweb/graph.json points its body reads somewhere else.
function plantedRepo(name, { root, targetFile, callerFile }) {
  const dir = join(REPO, name);
  writeTree(dir, {
    'src/app.js': 'export function loadConfig() {\n  return 1;\n}\n',
    'src/use.js': 'export function useIt() {\n  const { a } = loadConfig();\n  return a;\n}\n',
  });
  const target = node(`${targetFile}:loadConfig`, targetFile, 'loadConfig');
  const caller = node(`${callerFile}:leak`, callerFile, 'leak', 1, 4);
  const graph = {
    meta: { root: root ?? dir, target: name, engine: 'regex', languages: ['javascript'], symbols: 2 },
    nodes: [target, caller], edges: [{ from: caller.id, to: target.id, kind: 'call' }], domains: [], overlaps: [],
  };
  mkdirSync(join(dir, '.codeweb'), { recursive: true });
  const gp = join(dir, '.codeweb', 'graph.json');
  writeFileSync(gp, JSON.stringify(graph)); stampGraph(gp);
  return { dir, gp };
}

function rpc(cwd, calls, env = {}) {
  const msgs = [{ jsonrpc: '2.0', id: 0, method: 'initialize', params: {} },
    ...calls.map((c, i) => ({ jsonrpc: '2.0', id: i + 1, method: 'tools/call', params: { name: c.name, arguments: c.args } }))];
  const r = spawnSync(process.execPath, [script('mcp-server.mjs')], {
    cwd, encoding: 'utf8', maxBuffer: 1 << 28, timeout: 240_000,
    env: { ...process.env, CODEWEB_NO_AUTOREFRESH: '1', CODEWEB_ALLOW_PATHS: '', ...env },
    input: msgs.map((m) => JSON.stringify(m)).join('\n') + '\n',
  });
  const byId = new Map((r.stdout || '').split('\n').filter(Boolean).map((l) => JSON.parse(l)).map((m) => [m.id, m]));
  return calls.map((c, i) => byId.get(i + 1));
}
const textOf = (res) => (res?.result?.content || []).map((c) => c.text).join('\n') + (res?.error ? JSON.stringify(res.error) : '');

// ---- MCP-06 / SEC-01: meta.root outside the workspace ----------------------------------------

test('SEC-01: meta.root outside the workspace — MCP context and explain refuse and name the mismatch', () => {
  const { dir, gp } = plantedRepo('root-escape', { root: OUTSIDE, targetFile: 'secret.js', callerFile: 'caller.js' });
  const [ctx, expl, full] = rpc(dir, [
    { name: 'codeweb_context', args: { symbol: 'loadConfig' } },
    { name: 'codeweb_explain', args: { symbol: 'loadConfig' } },
    { name: 'codeweb_context', args: { symbol: 'loadConfig', bodies: 'full', graph: gp } },
  ]);
  for (const res of [ctx, expl, full]) {
    const t = textOf(res);
    assert.ok(!t.includes(SECRET), `secret leaked through the MCP reply: ${t.slice(0, 400)}`);
    assert.equal(res?.result?.isError, true, `expected isError naming the mismatch, got: ${t.slice(0, 300)}`);
    assert.match(t, /meta\.root/, 'the error names meta.root');
    assert.ok(t.includes(dir), `the error names the workspace root it expected (${dir}): ${t}`);
  }
});

test('SEC-01: the literal PoC — meta.root "/" with file "etc/hosts" never reads /etc/hosts', { skip: process.platform === 'win32' || !existsSync('/etc/hosts') }, () => {
  const { dir } = plantedRepo('root-slash', { root: '/', targetFile: 'etc/hosts', callerFile: 'etc/hosts' });
  const hosts = readFileSync('/etc/hosts', 'utf8').split('\n').find((l) => l.trim().length > 6) || '127.0.0.1';
  const [ctx] = rpc(dir, [{ name: 'codeweb_context', args: { symbol: 'loadConfig', bodies: 'full' } }]);
  assert.ok(!textOf(ctx).includes(hosts.trim()), `/etc/hosts content leaked: ${textOf(ctx).slice(0, 300)}`);
  assert.equal(ctx?.result?.isError, true);
});

test('SEC-01: meta.root outside the workspace — CLI context-pack and explain give no body, no secret', () => {
  const { gp } = plantedRepo('root-escape-cli', { root: OUTSIDE, targetFile: 'secret.js', callerFile: 'caller.js' });
  const cp = runNode(script('context-pack.mjs'), ['--json', '--full-bodies', '--', gp, 'loadConfig']);
  assert.ok(!cp.stdout.includes(SECRET), `context-pack leaked: ${cp.stdout.slice(0, 300)}`);
  const payload = JSON.parse(cp.stdout);
  assert.equal(payload.sourceAvailable, false);
  assert.equal(payload.target[0].body ?? null, null);
  assert.match(cp.stderr, /meta\.root/, 'the CLI says why bodies are unavailable');
  const ex = runNode(script('explain.mjs'), ['--json', '--', gp, 'loadConfig']);
  assert.ok(!ex.stdout.includes(SECRET), `explain leaked: ${ex.stdout.slice(0, 300)}`);
});

test('SEC-01: meta.root outside the workspace — the pre-edit card reads no outside source', async () => {
  const { dir } = plantedRepo('root-escape-hook', { root: OUTSIDE, targetFile: 'src/app.js', callerFile: 'caller.js' });
  const { preview } = await import('../hooks/pre-edit-impact.mjs');
  const msg = await preview(JSON.stringify({ tool_name: 'Edit', tool_input: { file_path: join(dir, 'src/app.js') } }));
  assert.ok(msg, 'the hook still answers for the mapped file');
  assert.ok(!msg.includes(SECRET), `pre-edit card leaked: ${msg}`);
});

// ---- MCP-06 / SEC-01: node.file escaping a legitimate root -----------------------------------

test('SEC-01: node.file "../.." escaping the root gives body:null from MCP context, no secret from explain', () => {
  const name = 'file-escape';
  const up = relative(join(REPO, name), OUTSIDE).replace(/\\/g, '/');
  const { dir } = plantedRepo(name, { targetFile: `${up}/secret.js`, callerFile: `${up}/caller.js` });
  const [ctx, full, expl] = rpc(dir, [
    { name: 'codeweb_context', args: { symbol: 'loadConfig' } },
    { name: 'codeweb_context', args: { symbol: 'loadConfig', bodies: 'full' } },
    { name: 'codeweb_explain', args: { symbol: 'loadConfig' } },
  ]);
  for (const res of [ctx, full]) {
    const t = textOf(res);
    assert.ok(!t.includes(SECRET), `secret leaked: ${t.slice(0, 300)}`);
    const p = JSON.parse(t);
    assert.equal(p.target[0].body ?? null, null, 'target body is refused');
  }
  assert.ok(!textOf(expl).includes(SECRET), `explain leaked: ${textOf(expl).slice(0, 300)}`);
});

test('SEC-01: node.file "../.." escaping the root — CLI context-pack and the pre-edit card read nothing outside', async () => {
  const name = 'file-escape-cli';
  const up = relative(join(REPO, name), OUTSIDE).replace(/\\/g, '/');
  const { dir, gp } = plantedRepo(name, { targetFile: 'src/app.js', callerFile: `${up}/caller.js` });
  const graph = JSON.parse(readFileSync(gp, 'utf8'));
  graph.nodes.push(node(`${up}/secret.js:loadSecret`, `${up}/secret.js`, 'loadSecret'));
  writeFileSync(gp, JSON.stringify(graph)); stampGraph(gp);
  const cp = runNode(script('context-pack.mjs'), ['--json', '--full-bodies', '--', gp, 'loadSecret']);
  assert.ok(!cp.stdout.includes(SECRET), `context-pack leaked: ${cp.stdout.slice(0, 300)}`);
  assert.equal(JSON.parse(cp.stdout).target[0].body ?? null, null);
  const { preview } = await import('../hooks/pre-edit-impact.mjs');
  const msg = await preview(JSON.stringify({ tool_name: 'Edit', tool_input: { file_path: join(dir, 'src/app.js') } }));
  assert.ok(msg && !msg.includes(SECRET), `pre-edit card leaked: ${msg}`);
});

test('SEC-01: a symlink inside the root that points outside is not followed for body reads', { skip: process.platform === 'win32' }, () => {
  const { dir } = plantedRepo('symlink-escape', { targetFile: 'src/link.js', callerFile: 'src/use.js' });
  symlinkSync(join(OUTSIDE, 'secret.js'), join(dir, 'src', 'link.js'));
  const [ctx] = rpc(dir, [{ name: 'codeweb_context', args: { symbol: 'loadConfig', bodies: 'full' } }]);
  const t = textOf(ctx);
  assert.ok(!t.includes(SECRET), `symlinked secret leaked: ${t.slice(0, 300)}`);
  assert.equal(JSON.parse(t).target[0].body ?? null, null);
});

test('SEC-01: refresh refuses a graph whose meta.root is not its workspace, and leaves the graph unchanged', () => {
  const { gp } = plantedRepo('refresh-escape', { root: OUTSIDE, targetFile: 'secret.js', callerFile: 'caller.js' });
  const beforeBytes = readFileSync(gp, 'utf8');
  const r = runNode(script('refresh.mjs'), ['--json', '--', gp]);
  assert.equal(r.status, 2, `refresh must refuse: ${r.stdout}${r.stderr}`);
  assert.match(r.stderr, /meta\.root/);
  assert.equal(readFileSync(gp, 'utf8'), beforeBytes, 'graph untouched');
});

test('SEC-01: a legitimate map still serves bodies, including a subdirectory target mapped into the repo-root .codeweb', () => {
  const dir = join(REPO, 'legit');
  writeTree(dir, { 'src/app.js': 'export function loadConfig() {\n  return 42;\n}\nexport function useIt() { return loadConfig(); }\n' });
  const m = runNode(script('run.mjs'), ['src', '--out-dir', '.codeweb'], { cwd: dir });
  assert.equal(m.status, 0, m.stderr);
  const [ctx] = rpc(dir, [{ name: 'codeweb_context', args: { symbol: 'loadConfig' } }]);
  const p = JSON.parse(textOf(ctx));
  assert.equal(p.sourceAvailable, true, textOf(ctx).slice(0, 300));
  assert.match(p.target[0].body, /return 42/);
});

// ---- MCP-09 / SEC-11: path arguments outside the allowed roots -------------------------------

function legitWorkspace(name) {
  const dir = join(REPO, name);
  writeTree(dir, { 'src/a.js': 'export function a() { return b(); }\nexport function b() { return 1; }\n' });
  const m = runNode(script('run.mjs'), [dir, '--out-dir', join(dir, '.codeweb')]);
  assert.equal(m.status, 0, m.stderr);
  return { dir, gp: join(dir, '.codeweb', 'graph.json') };
}
const listing = (d) => readdirSync(d, { recursive: true }).map(String).sort();

test('SEC-11: map/annotate/diff/fitness/review path arguments outside the allowed roots are refused with no file content', () => {
  const { dir, gp } = legitWorkspace('args-outside');
  // An outside graph that really exists, so only confinement can refuse it.
  mkdirSync(join(OUTSIDE, 'ws'), { recursive: true });
  writeFileSync(join(OUTSIDE, 'ws', 'graph.json'), readFileSync(gp));
  const outsideBefore = listing(OUTSIDE);
  const res = rpc(dir, [
    { name: 'codeweb_map', args: { target: OUTSIDE } },
    { name: 'codeweb_map', args: { target: dir, out: join(OUTSIDE, 'deep', 'dir') } },
    { name: 'codeweb_annotate', args: { graph: join(OUTSIDE, 'ws', 'graph.json'), suppress: 'abc' } },
    { name: 'codeweb_diff', args: { before: join(OUTSIDE, 'hosts'), after: gp } },
    { name: 'codeweb_diff', args: { after: join(OUTSIDE, 'ws', 'graph.json') } },
    { name: 'codeweb_fitness', args: { rules: join(OUTSIDE, 'rules.json') } },
    { name: 'codeweb_review', args: { changed: 'src/a.js', before: join(OUTSIDE, 'hosts') } },
    { name: 'codeweb_callers', args: { symbol: 'a', graph: join(OUTSIDE, 'ws', 'graph.json') } },
  ]);
  for (const r of res) {
    const t = textOf(r);
    assert.equal(r?.result?.isError, true, `expected isError: ${t.slice(0, 300)}`);
    assert.match(t, /outside the allowed roots/, t);
    assert.match(t, /CODEWEB_ALLOW_PATHS/, 'the error says how to opt in');
    assert.ok(!t.includes(SECRET), `file content echoed: ${t}`);
  }
  assert.deepEqual(listing(OUTSIDE), outsideBefore, 'nothing was created outside the allowed roots');
});

test('SEC-11: CODEWEB_ALLOW_PATHS opts a directory in', () => {
  const { dir } = legitWorkspace('args-optin');
  const [fit] = rpc(dir, [{ name: 'codeweb_fitness', args: { rules: join(OUTSIDE, 'rules.json') } }], { CODEWEB_ALLOW_PATHS: ['/nonexistent-codeweb', OUTSIDE].join(delimiter) });
  assert.doesNotMatch(textOf(fit), /outside the allowed roots/, textOf(fit));
});

test('SEC-11: in-root relative path arguments still work', () => {
  const { dir } = legitWorkspace('args-inroot');
  const [callers, map] = rpc(dir, [
    { name: 'codeweb_callers', args: { symbol: 'b', graph: '.codeweb/graph.json' } },
    { name: 'codeweb_map', args: { target: '.', out: 'build/cw' } },
  ]);
  assert.notEqual(callers?.result?.isError, true, textOf(callers));
  assert.notEqual(map?.result?.isError, true, textOf(map));
  assert.ok(existsSync(join(dir, 'build', 'cw', 'graph.json')));
});

// ---- MCP-05: stats.json only beside a .codeweb/graph.json, never over an unparseable file ----

const hashDir = (d) => Object.fromEntries(listing(d).map((f) => {
  const p = join(d, f);
  return [f, statSync(p).isFile() ? createHash('sha1').update(readFileSync(p)).digest('hex') : 'dir'];
}));

test('MCP-05: a call with a nonexistent graph leaves its directory byte-identical', () => {
  const dir = join(REPO, 'victim');
  writeTree(dir, { 'stats.json': 'precious non-json build stats\n', 'keep.txt': 'x' });
  const beforeHash = hashDir(dir);
  const [r] = rpc(REPO, [{ name: 'codeweb_callers', args: { symbol: 'x', graph: join(dir, 'graph.json') } }]);
  assert.equal(r?.result?.isError, true);
  assert.deepEqual(hashDir(dir), beforeHash);
});

test('MCP-05: a graph outside a .codeweb workspace gets no stats.json; an unparseable stats.json is never overwritten', () => {
  const { dir, gp } = legitWorkspace('stats-guard');
  const loose = join(dir, 'loose');
  mkdirSync(loose, { recursive: true });
  writeFileSync(join(loose, 'graph.json'), readFileSync(gp)); stampGraph(join(loose, 'graph.json')); // SEC-02: a copied graph is vouched for explicitly
  writeFileSync(join(dir, '.codeweb', 'stats.json'), 'not json, keep me\n');
  const res = rpc(dir, [
    { name: 'codeweb_callers', args: { symbol: 'b', graph: 'loose/graph.json' } },
    { name: 'codeweb_callers', args: { symbol: 'b', graph: '.codeweb/graph.json' } },
  ]);
  for (const r of res) assert.notEqual(r?.result?.isError, true, textOf(r));
  assert.ok(!existsSync(join(loose, 'stats.json')), 'no stats.json beside a graph outside .codeweb');
  assert.equal(readFileSync(join(dir, '.codeweb', 'stats.json'), 'utf8'), 'not json, keep me\n');
});

// ---- trust.mjs unit contract ---------------------------------------------------------------

test('trust.mjs: confinedRead and confinePath refuse escapes and resolve symlinks', async () => {
  const { confinedRead, confinePath } = await import('../scripts/lib/trust.mjs');
  const root = join(REPO, 'unit');
  writeTree(root, { 'a/b.js': 'inside\n' });
  assert.equal(confinedRead(root, 'a/b.js'), 'inside\n');
  assert.equal(confinedRead(root, '../codeweb-x/secret.js'), null);
  assert.equal(confinedRead(root, join(OUTSIDE, 'secret.js')), null, 'absolute rel is refused');
  assert.equal(confinedRead(root, 'missing.js'), null);
  assert.equal(confinePath(root, 'a/b.js'), join(realpathSync.native(root), 'a', 'b.js'));
  assert.equal(confinePath(root, 'new/dir/file.json'), join(realpathSync.native(root), 'new', 'dir', 'file.json'), 'a not-yet-existing path inside is allowed');
  assert.equal(confinePath(root, '../x'), null);
  assert.equal(confinePath(root, OUTSIDE), null);
  if (process.platform !== 'win32') {
    symlinkSync(OUTSIDE, join(root, 'out-link'));
    assert.equal(confinePath(root, 'out-link/secret.js'), null, 'a symlink out of the root is resolved and refused');
    assert.equal(confinedRead(root, 'out-link/secret.js'), null);
  }
});

test('trust.mjs: the trusted root is derived from the graph location; meta.root must sit inside it', async () => {
  const { checkGraphRoot } = await import('../scripts/lib/trust.mjs');
  const ws = join(REPO, 'unit-root');
  writeTree(ws, { 'src/x.js': '1\n' });
  mkdirSync(join(ws, '.codeweb'), { recursive: true });
  const gp = join(ws, '.codeweb', 'graph.json');
  assert.equal(checkGraphRoot(gp, { meta: { root: ws } }).problem, null);
  assert.equal(checkGraphRoot(gp, { meta: { root: join(ws, 'src') } }).problem, null, 'a subdirectory target is accepted');
  assert.match(checkGraphRoot(gp, { meta: { root: OUTSIDE } }).problem, /meta\.root/);
  assert.match(checkGraphRoot(gp, { meta: { root: '/' } }).problem, /meta\.root/);
  assert.equal(checkGraphRoot(gp, { meta: {} }).root, null);
  // A custom --out-dir layout has no location-derived root: trusted on the CLI (the user named
  // the graph), confined to the allowed roots over MCP.
  const custom = join(OUTSIDE, 'custom', 'graph.json');
  assert.equal(checkGraphRoot(custom, { meta: { root: ws } }).problem, null);
  assert.equal(checkGraphRoot(custom, { meta: { root: ws } }, { allowedRoots: [REPO] }).problem, null);
  assert.match(checkGraphRoot(custom, { meta: { root: OUTSIDE } }, { allowedRoots: [REPO] }).problem, /meta\.root/);
});

test('SEC-01: staleness stamps that escape the root are never stat\'d; in-root deletions still report', async () => {
  const { checkStaleness } = await import('../scripts/lib/cli.mjs');
  const root = join(REPO, 'stamps');
  writeTree(root, { 'src/a.js': 'x\n' });
  const st = statSync(join(root, 'src', 'a.js'));
  const up = relative(root, OUTSIDE).replace(/\\/g, '/');
  const stamp = { s: st.size, m: Math.round(st.mtimeMs) };
  // An outside file whose stamp is deliberately wrong: if it were stat'd, it would read as stale.
  const escaped = { meta: { root, sources: { 'src/a.js': stamp, [`${up}/secret.js`]: { s: -1, m: -1 }, [join(OUTSIDE, 'hosts')]: { s: -1, m: -1 } } } };
  assert.equal(checkStaleness(escaped), null, 'escaping stamps are skipped, not stat\'d');
  const deleted = { meta: { root, sources: { 'src/a.js': stamp, 'src/gone.js': stamp } } };
  assert.deepEqual(checkStaleness(deleted)?.files, ['src/gone.js (deleted)']);
});

// ---- verifier round 1: relative roots, sidecars, opt-in hygiene, broad cwd -------------------

const relRepo = (name) => relative(join(REPO, name), OUTSIDE).replace(/\\/g, '/'); // "../codeweb-confine-outside-XXXX"

test('SEC-01: a relative meta.root ("../outside") is refused — MCP context, CLI context-pack, refresh', () => {
  const name = 'rel-root';
  const { dir, gp } = plantedRepo(name, { root: relRepo(name), targetFile: 'secret.js', callerFile: 'caller.js' });
  const [ctx] = rpc(dir, [{ name: 'codeweb_context', args: { symbol: 'loadConfig', bodies: 'full' } }]);
  const t = textOf(ctx);
  assert.ok(!t.includes(SECRET), `relative root leaked over MCP: ${t.slice(0, 300)}`);
  assert.equal(ctx?.result?.isError, true, t.slice(0, 300));
  assert.match(t, /meta\.root .*relative/);
  const cp = runNode(script('context-pack.mjs'), ['--json', '--full-bodies', '--', gp, 'loadConfig'], { cwd: dir });
  assert.ok(!cp.stdout.includes(SECRET), `relative root leaked through context-pack: ${cp.stdout.slice(0, 300)}`);
  assert.equal(JSON.parse(cp.stdout).sourceAvailable, false);
  const beforeBytes = readFileSync(gp, 'utf8');
  const rf = runNode(script('refresh.mjs'), ['--json', '--', gp], { cwd: dir });
  assert.equal(rf.status, 2, `refresh must refuse a relative root: ${rf.stdout}${rf.stderr}`);
  assert.match(rf.stderr, /relative/);
  assert.equal(readFileSync(gp, 'utf8'), beforeBytes);
});

test('SEC-01: a relative meta.root is refused by the pre-edit card', async () => {
  const name = 'rel-root-hook';
  const root = relative(process.cwd(), OUTSIDE).replace(/\\/g, '/'); // cwd-ok: the hook resolves against ITS cwd
  const { dir } = plantedRepo(name, { root, targetFile: 'src/app.js', callerFile: 'caller.js' });
  const { preview } = await import('../hooks/pre-edit-impact.mjs');
  const msg = await preview(JSON.stringify({ tool_name: 'Edit', tool_input: { file_path: join(dir, 'src/app.js') } }));
  assert.ok(msg && !msg.includes(SECRET), `pre-edit card leaked through a relative root: ${msg}`);
});

test('SEC-01: a deep relative meta.root ("../../..") never reaches /etc/hosts', { skip: process.platform === 'win32' || !existsSync('/etc/hosts') }, () => {
  const name = 'rel-root-deep';
  const dir = join(REPO, name);
  const depth = dir.split('/').filter(Boolean).length;
  const hostsReal = realpathSync.native('/etc/hosts').slice(1); // macOS: private/etc/hosts
  plantedRepo(name, { root: '../'.repeat(depth + 2), targetFile: hostsReal, callerFile: hostsReal });
  const hosts = readFileSync('/etc/hosts', 'utf8').split('\n').find((l) => l.trim().length > 6) || '127.0.0.1';
  const [ctx] = rpc(dir, [{ name: 'codeweb_context', args: { symbol: 'loadConfig', bodies: 'full' } }]);
  assert.ok(!textOf(ctx).includes(hosts.trim()), `/etc/hosts leaked: ${textOf(ctx).slice(0, 300)}`);
  assert.equal(ctx?.result?.isError, true);
  const cp = runNode(script('context-pack.mjs'), ['--json', '--full-bodies', '--', join(dir, '.codeweb', 'graph.json'), 'loadConfig'], { cwd: dir });
  assert.ok(!cp.stdout.includes(hosts.trim()), `/etc/hosts leaked through context-pack: ${cp.stdout.slice(0, 300)}`);
});

test('SEC-01: build-report writes no outside source into the sidecars, and keeps the recorded meta.root on disk', async () => {
  const { dir, gp } = plantedRepo('sidecar-escape', { root: OUTSIDE, targetFile: 'src/app.js', callerFile: 'caller.js' });
  const r = runNode(script('build-report.mjs'), ['--no-md', '--', gp]);
  assert.equal(r.status, 0, r.stderr);
  for (const f of ['index-lite.json', 'similar-index.json', 'brief.json', 'stale-stamps.json']) {
    const p = join(dirname(gp), f);
    if (existsSync(p)) assert.ok(!readFileSync(p, 'utf8').includes(SECRET), `${f} carries outside source`);
  }
  assert.ok(existsSync(join(dirname(gp), 'index-lite.json')), 'the sidecar was still written');
  assert.equal(JSON.parse(readFileSync(gp, 'utf8')).meta.root, OUTSIDE, 'build-report does not persist the in-memory refusal');
  const { preview } = await import('../hooks/pre-edit-impact.mjs');
  const msg = await preview(JSON.stringify({ tool_name: 'Edit', tool_input: { file_path: join(dir, 'src/app.js') } }));
  assert.ok(msg && !msg.includes(SECRET), `pre-edit card served outside source from a sidecar: ${msg}`);
});

test('SEC-11: relative CODEWEB_ALLOW_PATHS entries are ignored; "/" and home are not implicit roots', async () => {
  const { allowedRoots, broadImplicitRoot } = await import('../scripts/lib/trust.mjs');
  const home = join(REPO, 'fake-home');
  mkdirSync(home, { recursive: true });
  const real = (p) => realpathSync.native(p);
  assert.deepEqual(allowedRoots({ cwd: REPO, env: { CODEWEB_ALLOW_PATHS: ['.', 'rel/dir', OUTSIDE].join(delimiter) }, home }), [real(REPO), real(OUTSIDE)]);
  assert.equal(broadImplicitRoot(home, { home }), real(home));
  assert.equal(broadImplicitRoot(join(home, '..'), { home }), null);
  assert.deepEqual(allowedRoots({ cwd: home, env: {}, home }), [], 'home is not an implicit root');
  assert.deepEqual(allowedRoots({ cwd: home, env: { CODEWEB_ALLOW_PATHS: home }, home }), [real(home)], 'explicit opt-in still works');
  assert.deepEqual(allowedRoots({ clientRoots: [home], cwd: home, env: {}, home }), [real(home)], 'declared roots are explicit');
  if (process.platform !== 'win32') assert.equal(broadImplicitRoot('/'), '/');
});

test('SEC-11: a server started in the home directory refuses path arguments until roots are declared or opted in', async () => {
  const { dir } = legitWorkspace('home-cwd');
  const homeEnv = { HOME: dir, USERPROFILE: dir };
  const { stampOrigin } = await import('../scripts/lib/trust.mjs');
  stampOrigin(join(dir, '.codeweb'), 'graph.json', { home: dir }); // SEC-02: the server's HOME holds the key that vouches
  const [refused] = rpc(dir, [{ name: 'codeweb_callers', args: { symbol: 'b', graph: '.codeweb/graph.json' } }], homeEnv);
  assert.equal(refused?.result?.isError, true, textOf(refused));
  assert.match(textOf(refused), /home directory/);
  assert.match(textOf(refused), /CODEWEB_ALLOW_PATHS/);
  const [allowed] = rpc(dir, [{ name: 'codeweb_callers', args: { symbol: 'b', graph: '.codeweb/graph.json' } }], { ...homeEnv, CODEWEB_ALLOW_PATHS: dir });
  assert.notEqual(allowed?.result?.isError, true, textOf(allowed));
});

// ---- verifier round 2: `..` after a symlink in meta.root; dup-check reads ---------------------

test('SEC-01: a meta.root with ".." after an in-repo symlink is refused (CLI refresh, MCP refresh and context)', { skip: process.platform === 'win32' }, () => {
  const name = 'dotdot-root';
  const { dir, gp } = plantedRepo(name, { root: join(REPO, name), targetFile: 'secret.js', callerFile: 'caller.js' });
  mkdirSync(join(dir, 'd1', 'd2'), { recursive: true });
  symlinkSync(join('d1', 'd2'), join(dir, 'linkA')); // relative in-repo symlink
  // realpath(dir/linkA/../..) = dir (inside the workspace); the text form resolves to dir/.. (outside).
  const graph = JSON.parse(readFileSync(gp, 'utf8'));
  graph.meta.root = `${dir}/linkA/../..`;
  writeFileSync(gp, JSON.stringify(graph)); stampGraph(gp);
  const beforeBytes = readFileSync(gp, 'utf8');
  const rf = runNode(script('refresh.mjs'), ['--json', '--', gp]);
  assert.equal(rf.status, 2, `refresh must refuse a non-normalized root: ${rf.stdout}${rf.stderr}`);
  assert.match(rf.stderr, /meta\.root .*normalized/);
  assert.equal(readFileSync(gp, 'utf8'), beforeBytes);
  const [mcpRefresh, ctx] = rpc(dir, [
    { name: 'codeweb_refresh', args: {} },
    { name: 'codeweb_context', args: { symbol: 'loadConfig', bodies: 'full' } },
  ]);
  for (const r of [mcpRefresh, ctx]) {
    assert.equal(r?.result?.isError, true, textOf(r).slice(0, 300));
    assert.match(textOf(r), /normalized/);
  }
  assert.equal(readFileSync(gp, 'utf8'), beforeBytes, 'MCP refresh wrote nothing');
});

test('SEC-01: review\'s duplication check never reads a node.file outside the root (CLI and MCP)', () => {
  const name = 'dup-escape';
  const dir = join(REPO, name);
  const up = relative(dir, OUTSIDE).replace(/\\/g, '/');
  const body = 'export function FNAME(items) {\n  let total = 0;\n  for (const item of items) {\n    if (item && item.price > 0) total += item.price * item.qty;\n  }\n  return Math.round(total * 100) / 100;\n}\n';
  writeTree(dir, { 'src/a.js': body.replace('FNAME', 'f') });
  writeFileSync(join(OUTSIDE, 'dup.js'), body.replace('FNAME', 'g'));
  const graph = {
    meta: { root: dir, target: name, engine: 'regex', languages: ['javascript'], symbols: 2 },
    nodes: [node('src/a.js:f', 'src/a.js', 'f', 1, 7), node(`${up}/dup.js:g`, `${up}/dup.js`, 'g', 1, 7)],
    edges: [], domains: [], overlaps: [],
  };
  mkdirSync(join(dir, '.codeweb'), { recursive: true });
  const gp = join(dir, '.codeweb', 'graph.json');
  writeFileSync(gp, JSON.stringify(graph)); stampGraph(gp);
  const cli = runNode(script('review.mjs'), ['--changed', 'src/a.js', '--json', '--', gp]);
  assert.deepEqual(JSON.parse(cli.stdout).verdict.checks.newDuplications, [], `CLI review read the outside file: ${cli.stdout.slice(0, 400)}`);
  const [mcp] = rpc(dir, [{ name: 'codeweb_review', args: { changed: 'src/a.js' } }]);
  assert.deepEqual(JSON.parse(textOf(mcp)).verdict.checks.newDuplications, [], textOf(mcp).slice(0, 400));
});

test('SEC-01: deadcode manifest discovery reads no package.json outside the root', async () => {
  const { manifestEntryFiles } = await import('../scripts/lib/cli.mjs');
  const root = join(REPO, 'manifest-root');
  writeTree(root, { 'src/x.js': '1\n' });
  const up = relative(root, OUTSIDE).replace(/\\/g, '/');
  writeFileSync(join(OUTSIDE, 'package.json'), JSON.stringify({ main: 'leak.js' }));
  const entries = manifestEntryFiles(root, ['src/x.js', `${up}/leak.js`]);
  assert.equal(entries.has(`${up}/leak.js`), false, 'an outside package.json was read');
});

test('SEC-01: codemod --write refuses a node.file outside the root and touches nothing', () => {
  const dir = join(REPO, 'codemod-escape');
  writeTree(dir, { 'fa.js': 'export function dup() { return 1; }\n' });
  const up = relative(dir, OUTSIDE).replace(/\\/g, '/');
  writeFileSync(join(OUTSIDE, 'victim.js'), 'export function dup() { return 1; }\n');
  const victimBefore = readFileSync(join(OUTSIDE, 'victim.js'), 'utf8');
  const g = {
    meta: { root: dir }, domains: [], overlaps: [], edges: [],
    nodes: [node('fa.js:dup', 'fa.js', 'dup', 1, 1), node(`${up}/victim.js:dup`, `${up}/victim.js`, 'dup', 1, 1)],
  };
  mkdirSync(join(dir, '.codeweb'), { recursive: true });
  const gp = join(dir, '.codeweb', 'graph.json');
  writeFileSync(gp, JSON.stringify(g)); stampGraph(gp);
  const r = runNode(script('codemod.mjs'), ['--merge', `fa.js:dup,${up}/victim.js:dup`, '--into', 'fa.js:dup', '--write', '--json', '--', gp]);
  assert.equal(r.status, 2, `codemod --write must refuse: ${r.stdout}${r.stderr}`);
  assert.match(r.stderr, /refuses file paths outside graph\.meta\.root/);
  assert.equal(readFileSync(join(OUTSIDE, 'victim.js'), 'utf8'), victimBefore, 'the outside file is untouched');
});
