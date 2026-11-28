// T1.8: harden the local server (CLI-13, SEC-10 host half, CLI-14).
//
// CLI-13 / SEC-10: serve.mjs bound 127.0.0.1 but answered any Host header, so a web page could
// DNS-rebind its own hostname to 127.0.0.1:<port> and read graph.json (absolute root, every symbol
// and path) through the browser. Reproduced: `Host: attacker.example:48217` -> 200 graph.json.
// A rebinding page's requests always carry the attacker's hostname in Host; only a request that
// names the loopback host AND the bound port is a request to this server.
//
// CLI-14: a busy port crashed serve.mjs with an unhandled 'error' event (a node:events stack
// trace), and `codeweb --serve` had no way to pick another port.
//
// Requests are written to a raw socket so the Host header is exactly what the test says; fetch()
// would set it from the URL.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createServer, connect } from 'node:net';
import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { tmpDir, cleanup, script, writeTree, runNode } from './helpers.mjs';

function startServe(dir, args = ['--port', '0']) {
  return new Promise((resolveP, reject) => {
    const child = spawn(process.execPath, [script('serve.mjs'), dir, ...args], { stdio: ['ignore', 'pipe', 'pipe'] });
    let buf = '';
    const t = setTimeout(() => { child.kill(); reject(new Error('serve did not announce a port')); }, 8000);
    child.stdout.on('data', (d) => {
      buf += d;
      const m = /127\.0\.0\.1:(\d+)/.exec(buf);
      if (m) { clearTimeout(t); resolveP({ child, port: Number(m[1]) }); }
    });
    child.on('exit', (code) => { clearTimeout(t); reject(new Error(`serve exited ${code}`)); });
  });
}

// One HTTP/1.1 request on a raw socket. `host === null` sends no Host header at all.
function rawGet(port, path, host) {
  return new Promise((resolveP, reject) => {
    const sock = connect(port, '127.0.0.1');
    let data = '';
    sock.setEncoding('utf8');
    sock.on('connect', () => {
      sock.write(`GET ${path} HTTP/1.1\r\n${host === null ? '' : `Host: ${host}\r\n`}Connection: close\r\n\r\n`);
    });
    sock.on('data', (d) => { data += d; });
    sock.on('end', () => {
      const m = /^HTTP\/1\.[01] (\d{3})/.exec(data);
      const [head, ...rest] = data.split('\r\n\r\n');
      const headers = Object.fromEntries(head.split('\r\n').slice(1).map((l) => [l.slice(0, l.indexOf(':')).toLowerCase(), l.slice(l.indexOf(':') + 1).trim()]));
      resolveP({ status: m ? Number(m[1]) : null, headers, body: rest.join('\r\n\r\n') });
    });
    sock.on('error', reject);
  });
}

// runNode with a deadline: a child that starts serving instead of failing is killed, so a broken
// test fails instead of hanging the suite. run.mjs starts serve.mjs as its own child, so the
// deadline kills the whole process group; killing run.mjs alone would orphan a live server.
function runNodeWithin(ms, file, args, env = {}) {
  return new Promise((resolveP) => {
    const child = spawn(process.execPath, [file, ...args], { env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'], detached: process.platform !== 'win32' });
    let stdout = '', stderr = '', timedOut = false;
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });
    const t = setTimeout(() => {
      timedOut = true;
      try {
        if (process.platform === 'win32') spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F']);
        else process.kill(-child.pid, 'SIGKILL');
      } catch { child.kill('SIGKILL'); }
    }, ms);
    child.on('close', (status, signal) => { clearTimeout(t); resolveP({ status, signal: timedOut ? 'deadline' : signal, stdout, stderr }); });
  });
}

const TINY_SRC = { 'src/a.js': "import { b } from './b.js';\nexport function a() { return b(); }\n", 'src/b.js': 'export function b() { return 1; }\n' };

// Hold a port on 127.0.0.1 so the server under test finds it busy.
function holdPort() {
  return new Promise((resolveP) => {
    const srv = createServer();
    srv.listen(0, '127.0.0.1', () => resolveP({ srv, port: srv.address().port }));
  });
}

test('CLI-13: a request whose Host names another site gets 403 (DNS rebinding)', async () => {
  const dir = tmpDir('codeweb-serve-');
  writeTree(dir, { 'report.html': '<p>map</p>', 'graph.json': '{"meta":{"root":"/private/repo"}}' });
  const { child, port } = await startServe(dir);
  try {
    for (const host of ['evil.example', `evil.example:${port}`, `127.0.0.1.evil.example:${port}`, `localhost.evil.example:${port}`, `xlocalhost:${port}`, `evil-localhost:${port}`, `x127.0.0.1:${port}`]) {
      const r = await rawGet(port, '/graph.json', host);
      assert.equal(r.status, 403, `Host: ${host} must be refused`);
      assert.doesNotMatch(r.body, /private\/repo/, `Host: ${host} must not see graph.json`);
    }
    // the right host on the wrong port is a different origin, so it is refused too
    assert.equal((await rawGet(port, '/graph.json', 'localhost:1')).status, 403);
    assert.equal((await rawGet(port, '/graph.json', '127.0.0.1')).status, 403, 'a port-less Host does not name this server');
    assert.notEqual((await rawGet(port, '/graph.json', null)).status, 200, 'no Host header, no file');
  } finally { child.kill(); cleanup(dir); }
});

test('CLI-13: loopback hosts with the bound port are served', async () => {
  const dir = tmpDir('codeweb-serve-');
  writeTree(dir, { 'report.html': '<p>map ok</p>' });
  const { child, port } = await startServe(dir);
  try {
    for (const host of [`127.0.0.1:${port}`, `localhost:${port}`, `[::1]:${port}`, `LocalHost:${port}`]) {
      const r = await rawGet(port, '/report.html', host);
      assert.equal(r.status, 200, `Host: ${host} is this server`);
      assert.match(r.body, /map ok/);
    }
    assert.equal((await rawGet(port, '/', `localhost:${port}`)).status, 200, '/ serves report.html');
  } finally { child.kill(); cleanup(dir); }
});

test('CLI-14: a busy port prints one sentence and exits 2, with no stack trace', async () => {
  const dir = tmpDir('codeweb-serve-');
  writeTree(dir, { 'report.html': '<p>map</p>' });
  const { srv, port } = await holdPort();
  try {
    const r = await runNodeWithin(10000, script('serve.mjs'), [dir, '--port', String(port)]);
    assert.equal(r.status, 2, `exit 2 on a busy port (got ${r.status}): ${r.stderr}`);
    const err = r.stderr.trim();
    assert.equal(err.split('\n').length, 1, `one line on stderr, got:\n${err}`);
    assert.match(err, new RegExp(`port ${port}.*in use`), 'names the port and the problem');
    assert.match(err, /--port/, 'says how to pick another port');
    assert.doesNotMatch(err, /node:events|EADDRINUSE|\n\s+at |Error:/, 'no stack trace or raw error');
  } finally { srv.close(); cleanup(dir); }
});

test('CLI-14: serve.mjs with no --port picks a free port, so a second server never collides', async () => {
  const dir = tmpDir('codeweb-serve-');
  writeTree(dir, { 'report.html': '<p>map</p>' });
  const a = await startServe(dir, []);
  try {
    const b = await startServe(dir, []);
    try {
      assert.notEqual(a.port, b.port);
      assert.equal((await rawGet(b.port, '/', `127.0.0.1:${b.port}`)).status, 200);
    } finally { b.child.kill(); }
  } finally { a.child.kill(); cleanup(dir); }
});

test('CLI-14: codeweb --serve forwards --port to the server', async () => {
  const dir = tmpDir('codeweb-serve-');
  writeTree(dir, TINY_SRC);
  const { srv, port } = await holdPort();
  try {
    // A busy port proves the flag reached serve.mjs without leaving a server running. If the
    // flag were dropped, serve.mjs would pick a free port and serve forever: the deadline kills it.
    const r = await runNodeWithin(60000, script('run.mjs'), [join(dir, 'src'), '--serve', '--port', String(port)], { CODEWEB_NO_STATS: '1', CODEWEB_NO_PROMO: '1' });
    assert.equal(r.signal, null, `the run was killed at the deadline (is --port still forwarded?):\n${r.stderr.slice(-2000)}`);
    assert.equal(r.status, 2, `a busy port is a usage error, exit 2 (got ${r.status})`);
    assert.match(r.stderr, new RegExp(`port ${port}.*in use`), `serve.mjs got port ${port}:\n${r.stderr}`);
    assert.doesNotMatch(r.stderr, /node:events|EADDRINUSE|\n\s+at /, 'no stack trace');
  } finally { srv.close(); cleanup(dir); }
});

test('CLI-14: codeweb --port without --serve is a usage error', () => {
  const dir = tmpDir('codeweb-serve-');
  writeTree(dir, { 'src/a.js': 'export function a() { return 1; }\n' });
  try {
    const r = runNode(script('run.mjs'), [join(dir, 'src'), '--port', '9000']);
    assert.equal(r.status, 2, r.stderr);
    assert.match(r.stderr, /--port.*--serve/);
  } finally { cleanup(dir); }
});

// Verifier round 1: `--port 70000` mapped the whole repo and then serve.mjs threw an uncaught
// RangeError (server.listen throws synchronously, so on('error') never saw it); `--port 1.5` was
// silently read as port 1.
test('CLI-14: serve.mjs refuses a port that is not a whole number from 0 to 65535', async () => {
  const dir = tmpDir('codeweb-serve-');
  writeTree(dir, { 'report.html': '<p>map</p>' });
  try {
    for (const bad of ['70000', '65536', '1.5', 'abc', '-1', '0x50', '']) {
      const r = await runNodeWithin(10000, script('serve.mjs'), [dir, '--port', bad]);
      assert.equal(r.signal, null, `--port "${bad}" started a server instead of failing`);
      assert.equal(r.status, 2, `--port "${bad}" exits 2 (got ${r.status}): ${r.stderr}`);
      const err = r.stderr.trim();
      assert.equal(err.split('\n').length, 1, `one line for --port "${bad}", got:\n${err}`);
      assert.match(err, /--port/, 'names the flag');
      assert.match(err, /0 to 65535/, 'says what is allowed');
      assert.doesNotMatch(err, /RangeError|ERR_SOCKET_BAD_PORT|\n\s+at /, 'no stack trace');
    }
  } finally { cleanup(dir); }
});

test('CLI-14: codeweb --serve --port 70000 exits 2 before mapping anything', async () => {
  const dir = tmpDir('codeweb-serve-');
  writeTree(dir, TINY_SRC);
  try {
    for (const bad of ['70000', '1.5', 'abc']) {
      const r = await runNodeWithin(60000, script('run.mjs'), [join(dir, 'src'), '--serve', '--port', bad], { CODEWEB_NO_STATS: '1', CODEWEB_NO_PROMO: '1' });
      assert.equal(r.signal, null, `--port "${bad}" was killed at the deadline`);
      assert.equal(r.status, 2, `--port "${bad}" exits 2 (got ${r.status}): ${r.stderr.slice(-2000)}`);
      const err = r.stderr.trim();
      assert.equal(err.split('\n').length, 1, `one line for --port "${bad}", got:\n${err.slice(-2000)}`);
      assert.match(err, /--port.*0 to 65535/);
      assert.doesNotMatch(err, /RangeError|ERR_SOCKET_BAD_PORT|\n\s+at /, 'no stack trace');
      assert.equal(existsSync(join(dir, 'src', '.codeweb')), false, `--port "${bad}": no map is built`);
    }
  } finally { cleanup(dir); }
});

// CLI-13 Verify: `/.scan-cache.json` -> 404. Host checking stops a rebinding page; the allowlist
// keeps a loopback client (any local process, or a browser tab on 127.0.0.1) to the report alone.
test('CLI-13: only the report is served; workspace data files get 404', async () => {
  const dir = tmpDir('codeweb-serve-');
  writeTree(dir, {
    'report.html': '<p>map</p>', 'report.md': '# map', 'graph.json': '{"meta":{"root":"/private/repo"}}',
    '.scan-cache.json': '{"secret":1}', 'history.jsonl': '{"secret":1}\n', 'stats.json': '{"secret":1}',
    'fragment.json': '{"secret":1}', 'overlap.md': 'secret', 'optimize.md': 'secret', 'annotations.json': '{"secret":1}',
    '.gitignore': '*', 'sub/report.html': 'secret',
  });
  const { child, port } = await startServe(dir);
  const host = `127.0.0.1:${port}`;
  try {
    for (const p of ['/.scan-cache.json', '/history.jsonl', '/stats.json', '/graph.json', '/fragment.json', '/overlap.md', '/optimize.md', '/annotations.json', '/.gitignore', '/sub/report.html', '/sub/', '/report.html/', '/%2escan-cache.json']) {
      const r = await rawGet(port, p, host);
      assert.equal(r.status, 404, `${p} is not part of the report`);
      assert.doesNotMatch(r.body, /secret|private\/repo/, `${p} leaks nothing`);
    }
    for (const p of ['/', '/report.html', '/report.html?x=1', '/report.md']) assert.equal((await rawGet(port, p, host)).status, 200, `${p} is served`);
  } finally { child.kill(); cleanup(dir); }
});

test('CLI-13: responses carry nosniff and same-origin resource policy', async () => {
  const dir = tmpDir('codeweb-serve-');
  writeTree(dir, { 'report.html': '<p>map</p>' });
  const { child, port } = await startServe(dir);
  try {
    for (const [p, host, status] of [['/report.html', `localhost:${port}`, 200], ['/.scan-cache.json', `localhost:${port}`, 404], ['/report.html', 'evil.example', 403]]) {
      const r = await rawGet(port, p, host);
      assert.equal(r.status, status, `${p} with Host ${host}`);
      assert.equal(r.headers['x-content-type-options'], 'nosniff', `${p} (${status}) has nosniff`);
      assert.equal(r.headers['cross-origin-resource-policy'], 'same-origin', `${p} (${status}) has CORP same-origin`);
    }
  } finally { child.kill(); cleanup(dir); }
});

// The allowlist must not break the report: build a real map, then fetch report.html and every
// same-origin URL it references (attributes, CSS url(), fetch/import/Worker string literals).
test('CLI-13: a real report still loads end to end through the server', async () => {
  const dir = tmpDir('codeweb-serve-');
  writeTree(dir, TINY_SRC);
  try {
    const built = await runNodeWithin(60000, script('run.mjs'), [join(dir, 'src')], { CODEWEB_NO_STATS: '1', CODEWEB_NO_PROMO: '1' });
    assert.equal(built.status, 0, built.stderr.slice(-2000));
    const ws = join(dir, 'src', '.codeweb');
    const { child, port } = await startServe(ws);
    const host = `127.0.0.1:${port}`;
    try {
      const page = await rawGet(port, '/', host);
      assert.equal(page.status, 200);
      assert.match(page.headers['content-type'], /text\/html/);
      assert.ok(page.body.length > 1000, 'the full report, not a stub');
      // Every reference that could resolve against this origin. Absolute URLs (https:, vscode:,
      // data:, mailto:), fragments and JS string concatenations are not requests to this server.
      const refs = new Set();
      let scanned = 0;
      const add = (u) => { scanned++; if (u && !/^(?:[a-z][a-z0-9+.-]*:|#|\/\/)/i.test(u) && !/['+\s]/.test(u)) refs.add(new URL(u, `http://${host}/report.html`).pathname); };
      for (const m of page.body.matchAll(/\b(?:src|href|action|poster|data)\s*=\s*["']([^"']*)["']/gi)) add(m[1]);
      for (const m of page.body.matchAll(/url\(\s*["']?([^"')]+)["']?\s*\)/gi)) add(m[1]);
      for (const m of page.body.matchAll(/\b(?:fetch|import|Worker|EventSource)\s*\(\s*["'`]([^"'`]+)["'`]/g)) add(m[1]);
      assert.ok(scanned > 0, 'the reference scan saw the report\'s links (it is not matching nothing)');
      for (const p of refs) assert.equal((await rawGet(port, p, host)).status, 200, `report.html loads ${p}`);
      // build-report's other output, the no-JS report, is served too.
      if (existsSync(join(ws, 'report.md'))) assert.equal((await rawGet(port, '/report.md', host)).status, 200);
      // and the rest of the real workspace is not
      for (const f of readdirSync(ws).filter((f) => !['report.html', 'report.md'].includes(f))) {
        assert.equal((await rawGet(port, `/${f}`, host)).status, 404, `/${f} from a real workspace is not served`);
      }
    } finally { child.kill(); }
  } finally { cleanup(dir); }
});
