// T6.2 (PLG-02, MCP-17): the MCP server finds the user's project from the client's MCP roots, not
// from its own working directory. Under Codex the server starts in the plugin cache, so a
// cwd-based `codeweb_map {}` mapped codeweb itself and wrote .codeweb/ into the install.
//
// The fake client below speaks the real handshake: it advertises (or not) the `roots` capability
// in initialize, answers the server's roots/list request, and can announce
// notifications/roots/list_changed. Every server runs from PLUGIN_ROOT, which is the server's own
// install directory, exactly as a Codex plugin install does.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { existsSync, realpathSync, mkdirSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { PLUGIN_ROOT, script, tmpDir, cleanup, writeTree } from './helpers.mjs';
import { projectDefault, rootPaths, installDirProblem, adoptionProblem } from '../scripts/lib/mcp-project.mjs';

const SERVER = script('mcp-server.mjs');
const HERMETIC = { CLAUDE_PROJECT_DIR: '', CODEWEB_ALLOW_PATHS: '', CODEWEB_WS: '' };

// A long-lived client: `roots` is the list it answers roots/list with, `rootsDelayMs` how long it
// takes to answer (both mutable between calls). `rootsAnswered` counts answers actually sent.
function fakeClient({ roots = null, env = {}, cwd = PLUGIN_ROOT, rootsDelayMs = 0 } = {}) {
  const child = spawn(process.execPath, [SERVER], { cwd, env: { ...process.env, ...HERMETIC, ...env }, stdio: ['pipe', 'pipe', 'pipe'] });
  const state = { roots, rootsRequests: 0, rootsAnswered: 0, rootsDelayMs };
  const waiters = new Map();
  const replies = new Map();
  const send = (m) => child.stdin.write(JSON.stringify(m) + '\n');
  createInterface({ input: child.stdout }).on('line', (line) => {
    const m = JSON.parse(line);
    if (m.method === 'roots/list') { // a server -> client request
      state.rootsRequests++;
      const answer = { jsonrpc: '2.0', id: m.id, result: { roots: (state.roots || []).map((p) => ({ uri: pathToFileURL(p).href, name: 'project' })) } };
      const deliver = () => { send(answer); state.rootsAnswered++; };
      if (state.rootsDelayMs) setTimeout(deliver, state.rootsDelayMs); else deliver();
      return;
    }
    if (m.id === undefined || m.method) return; // progress notifications
    replies.set(m.id, m);
    waiters.get(m.id)?.(m);
  });
  const reply = (id, ms = 60000) => replies.has(id) ? Promise.resolve(replies.get(id)) : new Promise((res, rej) => {
    const t = setTimeout(() => rej(new Error(`no reply to ${id} within ${ms}ms`)), ms);
    waiters.set(id, (m) => { clearTimeout(t); res(m); });
  });
  const init = async () => {
    send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: roots ? { roots: { listChanged: true } } : {}, clientInfo: { name: 'fake', version: '0' } } });
    await reply(1);
    send({ jsonrpc: '2.0', method: 'notifications/initialized' });
  };
  const call = (id, name, args = {}) => { send({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } }); return reply(id); };
  const close = () => { child.stdin.end(); setTimeout(() => child.kill('SIGKILL'), 2000).unref(); };
  return { state, send, init, call, close, child };
}

const textOf = (r) => (r?.result?.content?.[0]?.text || r?.error?.message || '').slice(0, 400);
function project(prefix) {
  const dir = tmpDir(prefix);
  writeTree(dir, { 'src/a.js': 'export function a() { return b(); }\nexport function b() { return 1; }\n' });
  return dir;
}

test('roots/list: codeweb_map {} maps the client\'s first file:// root, not the server cwd (PLG-02)', async () => {
  const proj = project('cw-roots-');
  const c = fakeClient({ roots: [proj] });
  try {
    await c.init();
    // Sent right after initialized, before the client has answered roots/list: the call must wait.
    const map = await c.call(2, 'codeweb_map', {});
    assert.notEqual(map.result?.isError, true, textOf(map));
    assert.ok(existsSync(join(proj, '.codeweb', 'graph.json')), `the project was mapped: ${textOf(map)}`);
    const { summary } = JSON.parse(map.result.content[0].text);
    assert.ok([proj, realpathSync(proj)].some((p) => summary.startsWith(`mapped ${p}:`)), summary);
    assert.ok(c.state.rootsRequests >= 1, 'the server asked for roots');
    // Discovery uses the same project: a graph-less query finds the map just built.
    const callers = await c.call(3, 'codeweb_callers', { symbol: 'b' });
    assert.notEqual(callers.result?.isError, true, textOf(callers));
  } finally { c.close(); cleanup(proj); }
});

test('no roots, no project env, cwd = install dir: codeweb_map {} refuses with guidance and writes nothing', async () => {
  const c = fakeClient();
  try {
    await c.init();
    const map = await c.call(2, 'codeweb_map', {});
    assert.equal(map.result?.isError, true, textOf(map));
    assert.match(textOf(map), /install directory/);
    assert.match(textOf(map), /pass target: <absolute project path> to codeweb_map/, 'the error names the call that fixes it');
    assert.equal(c.state.rootsRequests, 0, 'no roots/list without the client capability');
  } finally { c.close(); }
});

test('codeweb_map {target: <install dir>} is refused even when the path is allowed', async () => {
  const proj = project('cw-roots-self-');
  const c = fakeClient({ roots: [proj], env: { CODEWEB_ALLOW_PATHS: PLUGIN_ROOT } });
  try {
    await c.init();
    for (const [id, target] of [[2, PLUGIN_ROOT], [3, join(PLUGIN_ROOT, 'scripts')]]) {
      const map = await c.call(id, 'codeweb_map', { target });
      assert.equal(map.result?.isError, true, textOf(map));
      assert.match(textOf(map), /install directory/, textOf(map));
    }
  } finally { c.close(); cleanup(proj); }
});

test('notifications/roots/list_changed: the server re-reads roots and the default follows', async () => {
  const a = project('cw-roots-a-');
  const b = project('cw-roots-b-');
  const c = fakeClient({ roots: [a] });
  try {
    await c.init();
    await c.call(2, 'codeweb_stats', {}).catch(() => {}); // any call: roots are in by now
    c.state.roots = [b];
    c.send({ jsonrpc: '2.0', method: 'notifications/roots/list_changed' });
    const map = await c.call(3, 'codeweb_map', {});
    assert.notEqual(map.result?.isError, true, textOf(map));
    assert.ok(existsSync(join(b, '.codeweb', 'graph.json')), `the new root was mapped: ${textOf(map)}`);
    assert.ok(!existsSync(join(a, '.codeweb', 'graph.json')), 'the old root was not');
    assert.equal(c.state.rootsRequests, 2);
  } finally { c.close(); cleanup(a); cleanup(b); }
});

test('CLAUDE_PROJECT_DIR is the default when the client declares no roots', async () => {
  const proj = project('cw-roots-env-');
  const c = fakeClient({ env: { CLAUDE_PROJECT_DIR: proj } });
  try {
    await c.init();
    const map = await c.call(2, 'codeweb_map', {});
    assert.notEqual(map.result?.isError, true, textOf(map));
    assert.ok(existsSync(join(proj, '.codeweb', 'graph.json')));
  } finally { c.close(); cleanup(proj); }
});

test('a cwd outside the install directory is still the last-resort default', async () => {
  const proj = project('cw-roots-cwd-');
  const c = fakeClient({ cwd: proj });
  try {
    await c.init();
    const map = await c.call(2, 'codeweb_map', {});
    assert.notEqual(map.result?.isError, true, textOf(map));
    assert.ok(existsSync(join(proj, '.codeweb', 'graph.json')));
  } finally { c.close(); cleanup(proj); }
});

test('rootPaths decodes file:// URIs (percent-encoding included) and skips other schemes', () => {
  const spaced = join(tmpDir('cw-roots-uri-'), 'my project');
  assert.deepEqual(rootPaths([{ uri: 'https://example.com/x' }, { uri: pathToFileURL(spaced).href }, { uri: 42 }, null]), [spaced]);
  assert.ok(pathToFileURL(spaced).href.includes('%20'), 'the URI under test is really encoded');
});

test('projectDefault: roots > CLAUDE_PROJECT_DIR > cwd outside the install dir; no Codex variable', () => {
  const install = '/opt/codeweb';
  const env = { CLAUDE_PROJECT_DIR: '/claude', CODEX_PROJECT_DIR: '/codex' };
  assert.equal(projectDefault({ roots: ['/r1', '/r2'], env, cwd: '/cwd', installDir: install }).dir, '/r1');
  assert.equal(projectDefault({ roots: [], env, cwd: '/cwd', installDir: install }).dir, '/claude');
  assert.equal(projectDefault({ roots: [], env: { CODEX_PROJECT_DIR: '/codex' }, cwd: '/cwd', installDir: install }).dir, '/cwd', 'Codex 0.172 sets no project variable; codeweb reads none');
  assert.equal(projectDefault({ roots: [], env: {}, cwd: '/cwd', installDir: install }).dir, '/cwd');
  assert.equal(projectDefault({ roots: [], env: {}, cwd: '/opt/codeweb/sub', installDir: install }).dir, null);
});

test('installDirProblem: refuses the install dir unless the client declared a project inside it', () => {
  const install = realpathSync(PLUGIN_ROOT);
  assert.match(installDirProblem(join(install, 'src'), { declared: [], installDir: install }), /install directory/);
  assert.match(installDirProblem(install, { declared: [join(install, '..')], installDir: install }), /install directory/, 'a root that merely contains the install does not count');
  assert.equal(installDirProblem(install, { declared: [install], installDir: install }), null, 'a codeweb developer whose root is the checkout may map it');
  assert.equal(installDirProblem(tmpDir('cw-roots-out-'), { declared: [], installDir: install }), null);
});

// ---- Codex 0.172 (no roots, no project variable, cwd = plugin root): the first explicit map
// target becomes the session's project (lead ruling on PLG-02). ------------------------------------

function gitProject(prefix) {
  const dir = project(prefix);
  mkdirSync(join(dir, '.git')); // what a checkout has; a worktree has a .git file, also accepted
  return dir;
}

test('no roots: codeweb_map {target: <git repo>} maps it and adopts it as the project; no-target calls use it', async () => {
  const proj = gitProject('cw-adopt-');
  const c = fakeClient();
  try {
    await c.init();
    const map = await c.call(2, 'codeweb_map', { target: proj });
    assert.notEqual(map.result?.isError, true, textOf(map));
    assert.ok(existsSync(join(proj, '.codeweb', 'graph.json')));
    const callers = await c.call(3, 'codeweb_callers', { symbol: 'b' });
    assert.notEqual(callers.result?.isError, true, `graph discovery uses the adopted project: ${textOf(callers)}`);
    const again = await c.call(4, 'codeweb_map', {});
    assert.notEqual(again.result?.isError, true, `a no-target map maps the adopted project: ${textOf(again)}`);
    const sub = await c.call(5, 'codeweb_map', { target: join(proj, 'src'), out: join(proj, 'build', 'cw') });
    assert.notEqual(sub.result?.isError, true, `a directory inside the adopted project is in bounds: ${textOf(sub)}`);
  } finally { c.close(); cleanup(proj); }
});

test('adopted project: a later path argument outside it is refused', async () => {
  const proj = gitProject('cw-adopt-confine-');
  const other = gitProject('cw-adopt-other-');
  const c = fakeClient();
  try {
    await c.init();
    assert.notEqual((await c.call(2, 'codeweb_map', { target: proj })).result?.isError, true);
    const outside = await c.call(3, 'codeweb_callers', { symbol: 'b', graph: join(other, '.codeweb', 'graph.json') });
    assert.equal(outside.result?.isError, true, textOf(outside));
    assert.match(textOf(outside), /outside/, textOf(outside));
  } finally { c.close(); cleanup(proj); cleanup(other); }
});

test('adopted project: a second, different map target is refused with guidance, not widened', async () => {
  const proj = gitProject('cw-adopt-first-');
  const other = gitProject('cw-adopt-second-');
  const c = fakeClient();
  try {
    await c.init();
    assert.notEqual((await c.call(2, 'codeweb_map', { target: proj })).result?.isError, true);
    const second = await c.call(3, 'codeweb_map', { target: other });
    assert.equal(second.result?.isError, true, textOf(second));
    assert.match(textOf(second), /restart/i, textOf(second));
    assert.ok(!existsSync(join(other, '.codeweb')), 'the second project was not mapped');
  } finally { c.close(); cleanup(proj); cleanup(other); }
});

test('no roots: "/", the home directory, the install dir, a non-project dir and a relative target are not adopted', async () => {
  const bare = project('cw-adopt-bare-'); // source files but no .git and no manifest
  const c = fakeClient({ env: { CODEWEB_ALLOW_PATHS: '' } });
  try {
    await c.init();
    const cases = [['/', /filesystem root/], [homedir(), /home directory/], [PLUGIN_ROOT, /install directory/], [bare, /no \.git or project manifest/], ['src', /pass target: <absolute project path> to codeweb_map/]];
    let id = 10;
    for (const [target, why] of cases) {
      const r = await c.call(id++, 'codeweb_map', { target });
      assert.equal(r.result?.isError, true, `${target}: ${textOf(r)}`);
      assert.match(textOf(r), why, `${target}: ${textOf(r)}`);
    }
    assert.ok(!existsSync(join(bare, '.codeweb')), 'nothing was written');
    // None of the refusals adopted anything: a no-target map still asks for a target.
    assert.match(textOf(await c.call(id, 'codeweb_map', {})), /pass target: <absolute project path> to codeweb_map/);
  } finally { c.close(); cleanup(bare); }
});

test('adoptionProblem accepts a project manifest in place of .git, including *.csproj', () => {
  for (const manifest of ['package.json', 'pyproject.toml', 'go.mod', 'Cargo.toml', 'pom.xml', 'Gemfile', 'composer.json', 'App.csproj']) {
    const dir = tmpDir('cw-adopt-manifest-');
    writeFileSync(join(dir, manifest), '');
    assert.equal(adoptionProblem(dir).problem, undefined, manifest);
    assert.equal(adoptionProblem(dir).root, realpathSync(dir), manifest);
    cleanup(dir);
  }
});

test('adoptionProblem refuses a directory that contains the home or install directory, even with a manifest', () => {
  const parent = tmpDir('cw-adopt-parent-');
  writeFileSync(join(parent, 'package.json'), '{}');
  const child = join(parent, 'child');
  mkdirSync(child);
  assert.match(adoptionProblem(parent, { home: child }).problem, /contains your home directory/);
  assert.match(adoptionProblem(parent, { home: null, installDir: realpathSync(child) }).problem, /contains codeweb's own install directory/);
  assert.equal(adoptionProblem(parent, { home: null, installDir: null }).root, realpathSync(parent), 'the same directory is adoptable otherwise');
  assert.match(adoptionProblem(join(PLUGIN_ROOT, '..')).problem, /contains codeweb's own install directory/);
  cleanup(parent);
});

test('codeweb_map {} refuses a project that came from cwd or CLAUDE_PROJECT_DIR and is the home directory', async () => {
  const home = gitProject('cw-broad-home-');
  for (const [i, opts] of [{ cwd: home, env: { HOME: home, USERPROFILE: home } }, { env: { HOME: home, USERPROFILE: home, CLAUDE_PROJECT_DIR: home } }].entries()) {
    const c = fakeClient(opts);
    try {
      await c.init();
      const map = await c.call(2, 'codeweb_map', {});
      assert.equal(map.result?.isError, true, `case ${i}: ${textOf(map)}`);
      assert.match(textOf(map), /filesystem root or your home directory/, `case ${i}: ${textOf(map)}`);
      assert.ok(!existsSync(join(home, '.codeweb')), `case ${i}: nothing was written`);
    } finally { c.close(); }
  }
  cleanup(home);
});

// ---- late roots answers (verifier repro): the hold window is CODEWEB_ROOTS_WAIT_MS; an answer that
// arrives after it still sets the client's roots, and nothing is adopted while it is outstanding. ----

const until = async (pred, ms = 10000) => {
  const end = Date.now() + ms;
  while (!pred()) { if (Date.now() > end) throw new Error('condition not met in time'); await new Promise((r) => setTimeout(r, 20)); }
};

test('a roots answer later than the wait: no adoption meanwhile, and the late roots then govern the session', async () => {
  const projB = gitProject('cw-late-b-');
  const sibling = gitProject('cw-late-sibling-');
  const c = fakeClient({ roots: [projB], rootsDelayMs: 800, env: { CODEWEB_ROOTS_WAIT_MS: '100' } });
  try {
    await c.init();
    const early = await c.call(2, 'codeweb_map', { target: sibling });
    assert.equal(early.result?.isError, true, textOf(early));
    assert.match(textOf(early), /waiting for the client's MCP roots/, textOf(early));
    assert.match(textOf(early), /CLAUDE_PROJECT_DIR/, 'the waiting message names a way out for a client that never answers');
    assert.ok(!existsSync(join(sibling, '.codeweb')), 'the sibling was not adopted or mapped');
    await until(() => c.state.rootsAnswered === 1);
    const map = await c.call(3, 'codeweb_map', {});
    assert.notEqual(map.result?.isError, true, textOf(map));
    assert.ok(existsSync(join(projB, '.codeweb', 'graph.json')), `the late root was mapped: ${textOf(map)}`);
    const outside = await c.call(4, 'codeweb_map', { target: sibling });
    assert.equal(outside.result?.isError, true, `the declared boundary applies: ${textOf(outside)}`);
    assert.ok(!existsSync(join(sibling, '.codeweb')));
  } finally { c.close(); cleanup(projB); cleanup(sibling); }
});

test('a late roots answer after adoption replaces the adopted root', async () => {
  const sibling = gitProject('cw-late-adopted-');
  const projB = gitProject('cw-late-declared-');
  const c = fakeClient({ roots: [], env: { CODEWEB_ROOTS_WAIT_MS: '100' } }); // capability, but no roots yet
  try {
    await c.init();
    await until(() => c.state.rootsAnswered === 1);
    assert.notEqual((await c.call(2, 'codeweb_map', { target: sibling })).result?.isError, true, 'an empty roots answer allows adoption');
    c.state.roots = [projB];
    c.state.rootsDelayMs = 800;
    c.send({ jsonrpc: '2.0', method: 'notifications/roots/list_changed' });
    await until(() => c.state.rootsAnswered === 2);
    const map = await c.call(3, 'codeweb_map', {});
    assert.notEqual(map.result?.isError, true, textOf(map));
    assert.ok(existsSync(join(projB, '.codeweb', 'graph.json')), `the declared root replaced the adopted one: ${textOf(map)}`);
    const old = await c.call(4, 'codeweb_callers', { symbol: 'b', graph: join(sibling, '.codeweb', 'graph.json') });
    assert.equal(old.result?.isError, true, `the adopted root is no longer allowed: ${textOf(old)}`);
  } finally { c.close(); cleanup(sibling); cleanup(projB); }
});

test('CODEWEB_ROOTS_WAIT_MS is clamped: a huge value neither overflows the timer nor warns', async () => {
  const projB = gitProject('cw-clamp-b-');
  const c = fakeClient({ roots: [projB], env: { CODEWEB_ROOTS_WAIT_MS: '1e100' } });
  let stderr = '';
  c.child.stderr.on('data', (d) => { stderr += d; });
  try {
    await c.init();
    await until(() => c.state.rootsAnswered === 1);
    const map = await c.call(2, 'codeweb_map', {});
    assert.notEqual(map.result?.isError, true, textOf(map));
    assert.doesNotMatch(stderr, /TimeoutOverflowWarning/, stderr);
  } finally { c.close(); cleanup(projB); }
});
