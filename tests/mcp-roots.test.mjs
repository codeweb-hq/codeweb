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
import { existsSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { PLUGIN_ROOT, script, tmpDir, cleanup, writeTree } from './helpers.mjs';
import { projectDefault, rootPaths, installDirProblem } from '../scripts/lib/mcp-project.mjs';

const SERVER = script('mcp-server.mjs');
const HERMETIC = { CLAUDE_PROJECT_DIR: '', CODEWEB_ALLOW_PATHS: '', CODEWEB_WS: '' };

// A long-lived client: `roots` is the list it answers roots/list with (mutable between calls).
function fakeClient({ roots = null, env = {}, cwd = PLUGIN_ROOT } = {}) {
  const child = spawn(process.execPath, [SERVER], { cwd, env: { ...process.env, ...HERMETIC, ...env }, stdio: ['pipe', 'pipe', 'pipe'] });
  const state = { roots, rootsRequests: 0 };
  const waiters = new Map();
  const replies = new Map();
  const send = (m) => child.stdin.write(JSON.stringify(m) + '\n');
  createInterface({ input: child.stdout }).on('line', (line) => {
    const m = JSON.parse(line);
    if (m.method === 'roots/list') { // a server -> client request
      state.rootsRequests++;
      send({ jsonrpc: '2.0', id: m.id, result: { roots: (state.roots || []).map((p) => ({ uri: pathToFileURL(p).href, name: 'project' })) } });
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
    assert.match(textOf(map), /target/, 'the error names the argument that fixes it');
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
