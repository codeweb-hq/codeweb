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
import { spawn } from 'node:child_process';
import { createServer, connect } from 'node:net';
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
      resolveP({ status: m ? Number(m[1]) : null, body: data.split('\r\n\r\n').slice(1).join('\r\n\r\n') });
    });
    sock.on('error', reject);
  });
}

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
    for (const host of ['evil.example', `evil.example:${port}`, `127.0.0.1.evil.example:${port}`, `localhost.evil.example:${port}`]) {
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
  writeTree(dir, { 'report.html': '<p>map</p>', 'graph.json': '{"ok":true}' });
  const { child, port } = await startServe(dir);
  try {
    for (const host of [`127.0.0.1:${port}`, `localhost:${port}`, `[::1]:${port}`, `LocalHost:${port}`]) {
      const r = await rawGet(port, '/graph.json', host);
      assert.equal(r.status, 200, `Host: ${host} is this server`);
      assert.match(r.body, /"ok":true/);
    }
    assert.equal((await rawGet(port, '/', `localhost:${port}`)).status, 200, '/ serves report.html');
  } finally { child.kill(); cleanup(dir); }
});

test('CLI-14: a busy port prints one sentence and exits 2, with no stack trace', async () => {
  const dir = tmpDir('codeweb-serve-');
  writeTree(dir, { 'report.html': '<p>map</p>' });
  const { srv, port } = await holdPort();
  try {
    const r = runNode(script('serve.mjs'), [dir, '--port', String(port)]);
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
  writeTree(dir, { 'src/a.js': "import { b } from './b.js';\nexport function a() { return b(); }\n", 'src/b.js': 'export function b() { return 1; }\n' });
  const { srv, port } = await holdPort();
  try {
    // A busy port proves the flag reached serve.mjs without leaving a server running.
    const r = runNode(script('run.mjs'), [join(dir, 'src'), '--serve', '--port', String(port)], { env: { CODEWEB_NO_STATS: '1', CODEWEB_NO_PROMO: '1' } });
    assert.notEqual(r.status, 0, 'the run fails when the requested port is busy');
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
