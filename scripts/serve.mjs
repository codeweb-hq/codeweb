#!/usr/bin/env node
// codeweb serve — a zero-dependency static server for ONE workspace directory, localhost only.
// Some browsers hobble file:// pages (clipboard, hash routing quirks); `--serve` gives the
// report a real origin without any dependency. Binds 127.0.0.1 ONLY, never 0.0.0.0; path
// traversal is rejected by resolve+prefix check, and a path whose realpath leaves the root (a
// symlink to ~/.ssh committed inside .codeweb, SEC-10) is refused; nothing is ever written.
// CLI-13/SEC-10: binding loopback is not enough on its own. A web page can DNS-rebind its own
// hostname to 127.0.0.1 and read the workspace through the browser, so a request is answered
// only when its Host header names a loopback host AND the bound port; anything else gets 403.
//
// Usage: node serve.mjs [<dir>] [--port N] [--quiet]   (dir default: ./.codeweb; port default 0 = ephemeral)
// Exit: runs until interrupted; 2 on usage/IO or a busy port.

import { createServer } from 'node:http';
import { readFileSync, existsSync, statSync } from 'node:fs';
import { resolve, extname, sep } from 'node:path';
import { realpathOrNull, isInside } from './lib/trust.mjs';

const USAGE = 'usage: serve.mjs [<dir>] [--port N] [--quiet]   (serves one workspace dir on 127.0.0.1)';
import { die, parseArgs } from './lib/cli.mjs';

const { opts, pos } = parseArgs(process.argv.slice(2), {
  usage: USAGE,
  flags: { port: { type: 'number', default: 0, min: 0 }, quiet: { type: 'bool', default: false } },
});
const root = resolve(pos[0] || '.codeweb');
if (!existsSync(root) || !statSync(root).isDirectory()) die(`not a directory: ${root}\n${USAGE}`, 2);
const realRoot = realpathOrNull(root);

const TYPES = { '.html': 'text/html; charset=utf-8', '.json': 'application/json', '.md': 'text/markdown; charset=utf-8', '.js': 'text/javascript', '.mjs': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png' };

// CLI-13: the only Host values that name this server. Filled in once listen() knows the port.
const LOOPBACK_HOSTS = ['127.0.0.1', 'localhost', '[::1]'];
let allowedHosts = new Set();

const server = createServer((req, res) => {
  try {
    if (!allowedHosts.has(String(req.headers.host || '').toLowerCase())) { res.writeHead(403); res.end('forbidden'); return; }
    const path = decodeURIComponent((req.url || '/').split('?')[0]);
    const target = resolve(root, '.' + (path.endsWith('/') ? path + 'report.html' : path));
    // traversal guard: the resolved target must stay INSIDE the served root
    if (target !== root && !target.startsWith(root + sep)) { res.writeHead(403); res.end('forbidden'); return; }
    if (!existsSync(target) || statSync(target).isDirectory()) { res.writeHead(404); res.end('not found'); return; }
    // SEC-10: readFileSync follows symlinks, so the file actually read must also be inside the root
    const real = realpathOrNull(target);
    if (!real || !realRoot || !isInside(realRoot, real)) { res.writeHead(403); res.end('forbidden'); return; }
    res.writeHead(200, { 'content-type': TYPES[extname(target)] || 'application/octet-stream' });
    res.end(readFileSync(real));
  } catch { res.writeHead(500); res.end('error'); }
});
// CLI-14: a busy port was an unhandled 'error' event (a node:events stack trace).
server.on('error', (e) => {
  if (e.code === 'EADDRINUSE') die(`[codeweb] port ${opts.port} on 127.0.0.1 is already in use; pass --port <another port>, or --port 0 to pick a free one.`, 2);
  die(`[codeweb] cannot serve on 127.0.0.1:${opts.port} (${e.code || e.message}).`, 2);
});
server.listen(opts.port, '127.0.0.1', () => {
  const { port } = server.address();
  // Browsers omit the port from Host only when it is the scheme default.
  allowedHosts = new Set(LOOPBACK_HOSTS.flatMap((h) => (port === 80 ? [`${h}:${port}`, h] : [`${h}:${port}`])));
  console.log(`[codeweb] serving ${root} at http://127.0.0.1:${port}/report.html  (Ctrl-C to stop)`);
});
