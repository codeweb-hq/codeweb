#!/usr/bin/env node
// codeweb serve — a zero-dependency static server for ONE workspace directory, localhost only.
// Some browsers hobble file:// pages (clipboard, hash routing quirks); `--serve` gives the
// report a real origin without any dependency. Binds 127.0.0.1 ONLY, never 0.0.0.0; path
// traversal is rejected by resolve+prefix check, and a path whose realpath leaves the root (a
// symlink to ~/.ssh committed inside .codeweb, SEC-10) is refused; nothing is ever written.
// CLI-13/SEC-10: binding loopback is not enough on its own. A web page can DNS-rebind its own
// hostname to 127.0.0.1 and read the workspace through the browser, so a request is answered
// only when its Host header names a loopback host AND the bound port; anything else gets 403.
// It also serves only the report (SERVED below), so the scan cache, history and graph stay off
// the wire even for a loopback client: everything else is 404.
//
// Usage: node serve.mjs [<dir>] [--port N] [--quiet]   (dir default: ./.codeweb; port default 0 = ephemeral)
// Exit: runs until interrupted; 2 on usage/IO or a busy port.

import { createServer } from 'node:http';
import { readFileSync, existsSync, statSync } from 'node:fs';
import { resolve, extname, sep, dirname, basename } from 'node:path';
import { realpathOrNull, isInside } from './lib/trust.mjs';

const USAGE = 'usage: serve.mjs [<dir>] [--port N] [--quiet]   (serves one workspace dir on 127.0.0.1)';
import { die, parseArgs, rejectExtra, parsePort, PORT_RANGE_HINT } from './lib/cli.mjs';

const { opts, pos } = parseArgs(process.argv.slice(2), {
  usage: USAGE,
  flags: { port: { type: 'string', default: '0' }, quiet: { type: 'bool', default: false } },
});
rejectExtra(pos.slice(1), USAGE); // CLI-20: one workspace dir
const port = parsePort(opts.port);
if (port === null) die(`[codeweb] --port ${PORT_RANGE_HINT} (got "${opts.port}").`, 2);
const root = resolve(pos[0] || '.codeweb');
if (!existsSync(root) || !statSync(root).isDirectory()) die(`not a directory: ${root}\n${USAGE}`, 2);
const realRoot = realpathOrNull(root);

// CLI-13: the files the report needs, and nothing else. build-report writes report.html (graph
// data embedded, no local fetches, scripts, styles or images) and, with --md, report.md, its
// no-JS twin. graph.json, the scan cache, history.jsonl and stats.json are inputs for the CLI and
// MCP, which read them from disk; serving them only widened what a loopback client could read.
const SERVED = new Set(['report.html', 'report.md']);
// Every response, including 403 and 404: no MIME sniffing, and no cross-origin embedding.
const HEADERS = { 'x-content-type-options': 'nosniff', 'cross-origin-resource-policy': 'same-origin' };

const TYPES = { '.html': 'text/html; charset=utf-8', '.json': 'application/json', '.md': 'text/markdown; charset=utf-8', '.js': 'text/javascript', '.mjs': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png' };

// CLI-13: the only Host values that name this server. Filled in once listen() knows the port.
const LOOPBACK_HOSTS = ['127.0.0.1', 'localhost', '[::1]'];
let allowedHosts = new Set();

const server = createServer((req, res) => {
  const reply = (status, body, type) => { res.writeHead(status, type ? { ...HEADERS, 'content-type': type } : HEADERS); res.end(body); };
  try {
    if (!allowedHosts.has(String(req.headers.host || '').toLowerCase())) return reply(403, 'forbidden');
    const raw = decodeURIComponent((req.url || '/').split('?')[0]);
    const path = raw === '/' ? '/report.html' : raw;
    const target = resolve(root, '.' + path);
    // traversal guard: the resolved target must stay INSIDE the served root
    if (target !== root && !target.startsWith(root + sep)) return reply(403, 'forbidden');
    // CLI-13: only a top-level file the report needs; a name in a subdirectory is not the report
    if (dirname(target) !== root || !SERVED.has(basename(target)) || path.endsWith('/')) return reply(404, 'not found');
    if (!existsSync(target) || statSync(target).isDirectory()) return reply(404, 'not found');
    // SEC-10: readFileSync follows symlinks, so the file actually read must also be inside the root
    const real = realpathOrNull(target);
    if (!real || !realRoot || !isInside(realRoot, real)) return reply(403, 'forbidden');
    reply(200, readFileSync(real), TYPES[extname(target)] || 'application/octet-stream');
  } catch { reply(500, 'error'); }
});
// CLI-14: a busy port was an unhandled 'error' event (a node:events stack trace).
server.on('error', (e) => {
  if (e.code === 'EADDRINUSE') die(`[codeweb] port ${port} on 127.0.0.1 is already in use; pass --port <another port>, or --port 0 to pick a free one.`, 2);
  die(`[codeweb] cannot serve on 127.0.0.1:${port} (${e.code || e.message}).`, 2);
});
server.listen(port, '127.0.0.1', () => {
  const bound = server.address().port;
  // Browsers omit the port from Host only when it is the scheme default.
  allowedHosts = new Set(LOOPBACK_HOSTS.flatMap((h) => (bound === 80 ? [`${h}:${bound}`, h] : [`${h}:${bound}`])));
  console.log(`[codeweb] serving ${root} at http://127.0.0.1:${bound}/report.html  (Ctrl-C to stop)`);
});
