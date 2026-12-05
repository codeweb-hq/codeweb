#!/usr/bin/env node
// Read-only setup diagnostics. Resolves this running installation, never contacts
// a registry, installs a parser, maps source, or executes the target project's code.
import { existsSync, readFileSync, statSync, realpathSync } from 'node:fs';
import { dirname, join, resolve, delimiter } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { nearestWorkspace, checkStaleness, parseArgs, die, sameFile } from './lib/cli.mjs'; // CLI-10: symlink-safe entry guard
import { probeAst } from './lib/ts-engine.mjs';
import { trustGraphRoot } from './lib/trust.mjs'; // MCP-06/SEC-01: a root outside the workspace reads as unavailable
import { spawnCtags } from './lib/external-tools.mjs';
import { SCANNER_VERSION } from './extract-symbols.mjs'; // CLI-26: compared with the graph's recorded scanner
import { mapAnalysisSummary, NOT_BLOCKING_NOTE } from './lib/analysis-completeness.mjs';
import { getClientRecipe, inspectClientConfig, npxCommand, packageSpec, pinWarning } from './lib/client-setup.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

// CLI-26: the version of the codeweb package that owns a PATH executable (nearest package.json
// with this package's name, at most three directories up), or null when it is not one of ours.
function packageVersionOf(executable, name) {
  let dir = dirname(executable);
  for (let i = 0; i < 3; i++, dir = dirname(dir)) {
    try {
      const p = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'));
      if (p?.name === name) return typeof p.version === 'string' ? p.version : null;
    } catch { /* keep walking */ }
  }
  return null;
}

// MCP initialization exchange with this installed package's server on the current runtime.
// Config commands are never run. Synchronous exchange closes stdin and reaps the child; the
// timeout sends SIGKILL and bounds cleanup.
function serverInitializes() {
  const request = { jsonrpc: '2.0', id: 'doctor-init', method: 'initialize', params: {
    protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'codeweb-doctor', version: '1' },
  } };
  const server = spawnSync(process.execPath, [join(ROOT, 'scripts', 'mcp-server.mjs')], {
    input: JSON.stringify(request) + '\n', encoding: 'utf8', timeout: 8000, killSignal: 'SIGKILL', maxBuffer: 1 << 20,
  });
  let reply;
  try { reply = server.stdout?.trim().split('\n').map(line => JSON.parse(line)).find(row => row.id === request.id); } catch { /* invalid response */ }
  return Boolean(!server.error && !server.signal && server.status === 0 && reply?.jsonrpc === '2.0'
    && reply.result?.serverInfo?.name === 'codeweb' && reply.result?.capabilities?.tools && reply.result?.protocolVersion);
}

// CLI-09: the one doctor. `codeweb doctor`, `codeweb doctor <target>`, `codeweb --doctor [target]`
// and `node scripts/doctor.mjs` all return this report. A required check that does not pass has a
// matching error-level issue, so `ok` reads the same from `checks[]` and from `issues[]`.
export function diagnoseSetup({ cwd = process.cwd(), graphPath = null, client = null, config = null } = {}) {
  cwd = resolve(cwd);
  const issues = [], checks = [];
  const add = (name, status, message, required = true) => checks.push({ name, status, message, required });
  const packageInfo = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));
  const pathExecutables = {};
  for (const name of ['codeweb', 'codeweb-mcp']) {
    const suffixes = process.platform === 'win32' ? ['', '.cmd', '.exe'] : [''];
    const paths = (process.env.PATH || '').split(delimiter).flatMap((d) => suffixes.map((s) => join(d, name + s)));
    const found = paths.find((p) => { try { return statSync(p).isFile(); } catch { return false; } });
    pathExecutables[name] = found ? realpathSync(found) : null;
  }
  const pathVersions = Object.fromEntries(Object.entries(pathExecutables).map(([name, p]) => [name, p ? packageVersionOf(p, packageInfo.name) : null]));
  const installation = {
    root: ROOT, version: packageInfo.version,
    kind: existsSync(join(ROOT, '.git')) ? 'checkout' : 'packaged',
    entrypoint: resolve(process.argv[1] || fileURLToPath(import.meta.url)),
    nodeExecutable: process.execPath, nodeVersion: process.version, pathExecutables, pathVersions,
  };
  const compatible = Number(process.versions.node.split('.')[0]) >= 22;
  add('runtime', compatible ? 'pass' : 'fail', compatible ? 'Node meets the required version (22 or later).' : 'Install Node 22 or later.');
  if (!compatible) issues.push({ code: 'runtime-unsupported', level: 'error', next: 'Install Node 22 or later.' });
  if (!compatible) add('server', 'unknown', 'Server check requires a supported Node version.');
  else if (serverInitializes()) add('server', 'pass', 'The installed local MCP server completed initialization.');
  else {
    add('server', 'fail', 'Local MCP initialization failed or timed out. Reinstall this package and run doctor again.');
    issues.push({ code: 'server-failed', level: 'error', next: 'Local MCP initialization failed or timed out. Reinstall this package and run doctor again.' });
  }
  for (const [name, v] of Object.entries(pathVersions)) {
    if (v && v !== packageInfo.version) issues.push({ code: 'version-skew', level: 'warning', executable: name, pathVersion: v, runningVersion: packageInfo.version,
      next: `PATH ${name} is v${v} (${pathExecutables[name]}) but this doctor runs v${packageInfo.version}; agents and hooks that call ${name} get v${v}. Install one version or call this one by path.` });
  }
  const targetExists = existsSync(cwd) && statSync(cwd).isDirectory();
  if (!targetExists) issues.push({ code: 'target-missing', level: 'error', next: 'Pass an existing source directory as the target.' });
  const override = process.env.CODEWEB_WS ? resolve(process.env.CODEWEB_WS, 'graph.json') : null;
  const path = graphPath ? resolve(graphPath) : override || (targetExists ? nearestWorkspace(cwd)?.path : null);
  const graph = { path: path || null, status: 'missing', root: null, freshness: 'unknown' };
  if (!path || !existsSync(path)) {
    issues.push({ code: 'graph-missing', level: 'error', next: 'Build a map at this target; correct or unset CODEWEB_WS if it points elsewhere.', command: [process.execPath, join(ROOT, 'scripts/run.mjs'), cwd] });
  } else {
    try {
      const g = JSON.parse(readFileSync(path, 'utf8'));
      if (!Array.isArray(g.nodes) || !Array.isArray(g.edges)) throw new Error('expected nodes and edges arrays');
      trustGraphRoot(g, path);
      graph.status = g.nodes.length ? 'mapped' : 'empty';
      graph.root = g.meta?.root || null;
      graph.symbols = g.nodes.length;
      graph.engine = g.meta?.engine || 'unknown';
      graph.baseline = existsSync(join(dirname(path), 'graph.baseline.json')) ? join(dirname(path), 'graph.baseline.json') : null;
      // CLI-26: a map built by another codeweb or scanner can disagree with what this version extracts.
      graph.codewebVersion = g.meta?.codewebVersion ?? null;
      graph.scannerVersion = g.meta?.scannerVersion ?? null;
      const remap = [process.execPath, join(ROOT, 'scripts/run.mjs'), graph.root || cwd];
      if (graph.codewebVersion == null) {
        issues.push({ code: 'graph-version-skew', level: 'warning', next: `The graph has no recorded codeweb version (built before versions were stamped); remap with v${packageInfo.version}.`, command: remap });
      } else if (graph.codewebVersion !== packageInfo.version || graph.scannerVersion !== SCANNER_VERSION) {
        issues.push({ code: 'graph-version-skew', level: 'warning', next: `The graph was built by v${graph.codewebVersion} (scanner ${graph.scannerVersion ?? 'unknown'}); this is v${packageInfo.version} (scanner ${SCANNER_VERSION}). Remap so answers match this version.`, command: remap });
      }
      // CLI-26: incomplete analysis is the most common gate surprise; name it with its count.
      graph.analysis = mapAnalysisSummary(g.meta?.analysis);
      if (graph.analysis.status === 'incomplete') {
        const n = graph.analysis.diagnosticCount;
        issues.push({ code: 'graph-incomplete', level: 'warning', diagnosticCount: n, recallLimitCount: graph.analysis.recallLimitCount,
          next: `${n} known extraction limit${n === 1 ? '' : 's'}; see graph.meta.analysis.diagnostics. Gates block only on limits a change touches; ${NOT_BLOCKING_NOTE}.` });
      }
      const sourceAvailable = !!graph.root && existsSync(graph.root) && statSync(graph.root).isDirectory();
      if (!sourceAvailable) issues.push({ code: 'source-unavailable', level: 'error', next: 'Restore graph.meta.root or remap the repository at its current source root.' });
      const sources = g.meta?.sources;
      const stamped = !!sources && typeof sources === 'object' && !Array.isArray(sources) && Object.keys(sources).length > 0
        && Object.values(sources).every((st) => st && Number.isFinite(st.s) && Number.isFinite(st.m));
      const stale = sourceAvailable && stamped ? checkStaleness(g, { verify: true }) : null;
      graph.freshness = stale ? 'stale' : sourceAvailable && stamped ? 'unchanged-stamps' : 'unknown';
      if (stale) {
        graph.stale = stale;
        issues.push({ code: 'graph-stale', level: 'error', next: 'Refresh this graph (MCP: codeweb_refresh).', command: [process.execPath, join(ROOT, 'scripts/refresh.mjs'), path] });
      } else if (sourceAvailable && !stamped) issues.push({ code: 'freshness-unknown', level: 'error', next: 'Refresh or remap to record source stamps before relying on locations.' });
      if (!g.nodes.length) issues.push({ code: 'graph-empty', level: 'error', next: 'Map the code root containing supported source; an empty map cannot answer structural questions.' });
    } catch (e) {
      graph.status = 'invalid';
      issues.push({ code: 'graph-invalid', level: 'error', detail: e.message, next: 'Rebuild the map with codeweb <source-root>; do not treat invalid graph data as an empty result.' });
    }
  }
  if (!targetExists) add('graph', 'fail', 'The target is not a directory. Pass an existing source directory as the target.');
  else if (graph.status === 'mapped') add('graph', 'pass', 'A readable graph with nodes and edges is present.');
  else if (graph.status === 'empty') add('graph', 'fail', 'The graph has no symbols. Map the code root containing supported source.');
  else add('graph', 'fail', `No valid graph is available. Run: ${npxCommand()} ${cwd === resolve(process.cwd()) ? '.' : cwd}`);
  if (graph.freshness === 'stale') add('freshness', 'fail', 'Mapped source files or directories changed. Rebuild the map before a query.');
  else if (graph.freshness === 'unchanged-stamps') add('freshness', 'pass', 'Recorded source stamps match local files. Files outside recorded directories are not checked.');
  else add('freshness', 'unknown', 'Freshness is unverified: source root or file stamps are unavailable. Rebuild the map.');
  const ast = probeAst();
  const ctags = spawnCtags(['--version'], { encoding: 'utf8', timeout: 2000 });
  const parsers = { regex: true, universalCtags: ctags.status === 0 && /Universal Ctags/i.test(ctags.stdout), ast, probeOnly: true };
  if (!ast.ts) issues.push({ code: 'optional-ast-unavailable', level: 'warning', next: 'Regex extraction remains available. For AST support, reinstall Codeweb with optional dependencies enabled in this installation.' });
  if (client) {
    let result;
    try { result = inspectClientConfig(getClientRecipe(client), readFileSync(resolve(config), 'utf8')); }
    catch { result = { status: 'fail', message: 'Cannot read the supplied configuration file.' }; }
    add('configuration', result.status, result.message);
    if (result.status !== 'pass') issues.push({ code: 'configuration-unverified', level: 'error', next: result.message });
    // CLI-22: the unpinned recipe still launches, but runs whatever npm serves as latest on each start.
    if (result.pinned === false) {
      const next = `The recipe has no fixed version (none, or a dist-tag such as latest), so each client start runs whatever npm serves for it. Pin it: replace the package with ${packageSpec()}.`;
      add('pin', 'warn', next, false);
      issues.push({ code: 'recipe-unpinned', level: 'warning', next });
    }
  }
  // CLI-26: version skew and incomplete analysis as named, non-required checks.
  const skew = issues.filter((i) => i.code === 'version-skew' || i.code === 'graph-version-skew');
  add('version', skew.length ? 'warn' : 'pass', skew.length ? skew.map((i) => i.next).join(' ') : `PATH executables and the graph match v${installation.version}.`, false);
  const incompleteIssue = issues.find((i) => i.code === 'graph-incomplete');
  if (incompleteIssue) add('analysis', 'warn', incompleteIssue.next, false);
  else if (graph.analysis) add('analysis', 'pass', 'The map records no known extraction limits.', false);
  add('editor', 'unknown', 'Editor connection is unverified. A local server check does not establish an editor connection. Run a caller query in your client.', false);
  const ok = checks.every((check) => !check.required || check.status === 'pass');
  return { ok, installation, target: cwd, graph, parsers, issues, checks, editorConnection: 'unverified' };
}

export function runDoctor({ target = '.', graph = null, client = null, config = null, json = false } = {}) {
  const result = diagnoseSetup({ cwd: target, graphPath: graph, client, config });
  // CLI-22: a check that prints a codeweb command says so when the command cannot be pinned.
  if (result.checks.some((check) => check.message.includes('@ghostlygawd/codeweb'))) { const unpinned = pinWarning(); if (unpinned) console.error(unpinned); }
  if (json) console.log(JSON.stringify(result));
  else {
    console.log(`codeweb doctor: ${result.ok ? 'ready' : 'setup needs attention'}`);
    for (const check of result.checks) console.log(`${check.status.toUpperCase()} ${check.name}: ${check.message}`);
    console.log(`  installation: ${result.installation.root} (${result.installation.kind}, v${result.installation.version})`);
    console.log(`  node: ${result.installation.nodeVersion} — ${result.installation.nodeExecutable}`);
    for (const [name, path] of Object.entries(result.installation.pathExecutables)) console.log(`  PATH ${name}: ${path || 'not found'}`);
    console.log(`  graph: ${result.graph.path || 'not found'} — ${result.graph.status}, freshness ${result.graph.freshness}`);
    console.log(`  source root: ${result.graph.root || 'unknown'}`);
    console.log(`  parsers (availability probe only): regex available; Universal Ctags ${result.parsers.universalCtags}; AST ${Object.entries(result.parsers.ast).filter(([, v]) => v === true).map(([k]) => k).join(', ') || 'unavailable'}`);
    for (const issue of result.issues) {
      console.log(`  ${issue.level} ${issue.code}: ${issue.next}`);
      if (issue.command) console.log(`    command argv: ${JSON.stringify(issue.command)}`);
    }
  }
  return result.ok ? 0 : 2;
}

export function runDoctorCommand(args = process.argv.slice(2)) {
  const usage = 'usage: codeweb doctor [target] [--graph <file>] [--client <client> --config <file>] [--json]\nCheck local runtime, server, graph, and supplied configuration. Editor connection stays unverified.';
  const { opts, pos } = parseArgs(args, { usage, flags: {
    graph: { type: 'string' }, client: { type: 'string' }, config: { type: 'string' }, json: { type: 'bool', default: false },
  } });
  if (pos.length > 1 || Boolean(opts.client) !== Boolean(opts.config) || (opts.client && !getClientRecipe(opts.client))) die(usage, 2);
  process.exitCode = runDoctor({ target: pos[0] ?? '.', graph: opts.graph, client: opts.client, config: opts.config, json: opts.json });
}
if (process.argv[1] && sameFile(process.argv[1], fileURLToPath(import.meta.url))) runDoctorCommand();
