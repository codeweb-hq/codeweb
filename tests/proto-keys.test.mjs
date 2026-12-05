// SEC-12: repo-derived strings (directory names, file paths, symbol names, domain names) must
// never be used as keys of a plain `{}`. A top-level `__proto__/` directory used to crash the
// cluster stage (`dc['__proto__'] = …` is swallowed by the prototype setter, so the count object
// stayed empty), which made `run.mjs` exit 1 and the CI gate report "inconclusive". Reads such as
// `counts['constructor'] || 0` return Object.prototype members instead of "absent".
//
// The test is differential: it maps an "evil" fixture whose directories, files and functions are
// named __proto__, constructor, prototype, toString, hasOwnProperty and valueOf, plus a "safe"
// twin where each of those names is replaced by a same-length neutral name that sorts in the same
// place. Every output (graph.json, brief, gate, MCP tool results) must be identical once the safe
// names are mapped back. Any dictionary that mishandles a prototype key shows up as a difference.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { join } from 'node:path';
import { runNode, script, tmpDir, cleanup, writeTree, fixtureGitIdentity, MCP_ALLOW_TMP, PLUGIN_ROOT } from './helpers.mjs';

const hasGit = spawnSync('git', ['--version'], { encoding: 'utf8' }).status === 0;

// [evil, safe]: same length, same position in a sorted listing of the fixture's names, and the
// same substring relations (prototype contains proto, so proxotype contains proxo).
const PAIRS = [
  ['__proto__', '__proxo__'],
  ['constructor', 'constructar'],
  ['prototype', 'proxotype'],
  ['toString', 'toStrong'],
  ['hasOwnProperty', 'hasOwnPropurty'],
  ['valueOf', 'valueOx'],
];
const EVIL = PAIRS.map(([e]) => e);

// The regex tier deliberately skips a function literally named `constructor` (it is in
// KEYWORDS, so class constructors are not mapped as free functions). That dir gets `ctorFn`.
function fixtureFiles(mode) {
  const N = (e) => (mode === 'evil' ? e : PAIRS.find((p) => p[0] === e)[1]);
  const files = {};
  for (const e of EVIL) {
    const d = N(e), fn = e === 'constructor' ? 'ctorFn' : N(e);
    files[`${d}/${d}.js`] = `import { helper } from '../lib/util.js';\nexport function ${fn}() { return helper() + inner_${d}(); }\nfunction inner_${d}() { return 1; }\n`;
    files[`${d}/${d}.test.js`] = `import { ${fn} } from './${d}.js';\ntest('x', () => ${fn}());\n`;
  }
  files[`${N('__proto__')}.js`] = `export function ${N('toString')}() { return 1; }\nexport function ${N('hasOwnProperty')}() { return ${N('toString')}(); }\nexport function ${N('valueOf')}() { return ${N('hasOwnProperty')}() + ${N('toString')}(); }\n`;
  files['lib/util.js'] = `export function helper() { return ${N('__proto__')}Helper(); }\nfunction ${N('__proto__')}Helper() { return 2; }\n`;
  return files;
}

// A benign working-tree change for the gate: one new caller per directory.
function changeFiles(mode) {
  const N = (e) => (mode === 'evil' ? e : PAIRS.find((p) => p[0] === e)[1]);
  const files = {};
  for (const e of EVIL) {
    const d = N(e);
    files[`${d}/${d}-extra.js`] = `import { helper } from '../lib/util.js';\nexport function extra_${d}() { return helper(); }\n`;
  }
  return files;
}

const git = (repo, ...args) => {
  const r = spawnSync('git', ['-C', repo, ...args], { encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`);
  return r.stdout.trim();
};

function makeRepo(parent, mode) {
  const repo = join(parent, mode);
  writeTree(repo, fixtureFiles(mode));
  git(repo, 'init', '-q');
  const id = fixtureGitIdentity();
  git(repo, 'config', 'user.email', id.email);
  git(repo, 'config', 'user.name', id.name);
  git(repo, 'config', 'commit.gpgsign', 'false');
  git(repo, 'add', '-A');
  git(repo, 'commit', '-q', '-m', 'base');
  return repo;
}

// Map a safe-side string back to evil names, and drop what legitimately differs between two
// checkouts (absolute roots, mtimes, content hashes of the renamed files, timestamps, timings).
let ROOT;
// Shingles and search terms are case-folded (search also drops `_`) and markdown escapes `_`,
// so map those spellings back too.
const spellings = (w) => [w, w.toLowerCase(), w.replace(/_/g, '\\_'), w.replace(/_/g, '').toLowerCase()];
const back = (s) => PAIRS.reduce((t, [e, x]) => {
  const es = spellings(e);
  return spellings(x).reduce((u, sx, i) => u.split(sx).join(es[i]), t);
}, s);
const scrub = (s) => s
  .split(join(ROOT, 'evil')).join('<repo>').split(join(ROOT, 'safe')).join('<repo>')
  .replace(/\d{4}-\d\d-\d\dT[\d:.]+Z/g, '<time>')
  .replace(/\\?"(m|h|mtimeMs|graphMtimeMs)\\?":(\\?"[^"\\]*\\?"|[\d.]+)/g, '"$1":0')
  .replace(/\b\d{13}(\.\d+)?\b/g, '<mtime>')
  .replace(/\b[0-9a-f]{16,64}\b/g, '<hash>')
  .replace(/\d+(\.\d+)?\s?ms\b/g, '<ms>');
function same(evil, safe, what) {
  const a = scrub(evil), b = scrub(back(safe));
  if (a === b) return;
  let i = 0;
  while (a[i] === b[i]) i++;
  const at = (s) => s.slice(Math.max(0, i - 200), i + 200);
  assert.fail(`${what}: evil and safe outputs differ at char ${i}\n  evil: ${at(a)}\n  safe: ${at(b)}`);
}

let repos;
before(() => {
  if (!hasGit) return;
  ROOT = tmpDir('codeweb-protokeys-');
  repos = { evil: makeRepo(ROOT, 'evil'), safe: makeRepo(ROOT, 'safe') };
});
after(() => { if (ROOT) cleanup(ROOT); });

const skip = hasGit ? false : 'git not available';

test('SEC-12: mapping a repo with __proto__/constructor/toString dirs, files and functions succeeds', { skip }, () => {
  for (const mode of ['evil', 'safe']) {
    const r = runNode(script('run.mjs'), [repos[mode], '--target', 'fixture']);
    assert.equal(r.status, 0, `${mode}: run.mjs must exit 0\nstdout:\n${r.stdout}\nstderr:\n${r.stderr}`);
  }
  const graph = JSON.parse(readFileSync(join(repos.evil, '.codeweb', 'graph.json'), 'utf8'));
  const ids = new Set(graph.nodes.map((n) => n.id));
  for (const id of ['__proto__/__proto__.js:__proto__', 'prototype/prototype.js:prototype', 'toString/toString.js:toString',
    'hasOwnProperty/hasOwnProperty.js:hasOwnProperty', 'valueOf/valueOf.js:valueOf', '__proto__.js:toString',
    '__proto__.js:hasOwnProperty', '__proto__.js:valueOf', 'constructor/constructor.js:ctorFn']) {
    assert.ok(ids.has(id), `graph has node ${id}`);
  }
  const domains = new Map(graph.domains.map((d) => [d.name, d.nodes]));
  for (const d of ['__proto__', 'constructor', 'prototype', 'toString', 'hasOwnProperty', 'valueOf']) {
    const expected = graph.nodes.filter((n) => n.domain === d).length;
    assert.ok(expected > 0, `some node is in domain ${d}`);
    assert.equal(domains.get(d), expected, `domain ${d} counts its own nodes`);
  }
  assert.ok(Object.hasOwn(graph.meta.sources, '__proto__.js') && Object.hasOwn(graph.meta.sources, '__proto__/__proto__.js'),
    'meta.sources stamps the __proto__ files');
});

test('SEC-12: every map artifact equals the safe twin once names are mapped back', { skip }, () => {
  for (const f of ['fragment.json', 'graph.json', 'report.md', 'report.html', 'overlap.md', 'optimize.json', 'brief.json',
    'index-lite.json', 'hook-baseline.json', 'similar-index.json', 'stale-stamps.json', '.scan-cache.json']) {
    const a = readFileSync(join(repos.evil, '.codeweb', f), 'utf8');
    const b = readFileSync(join(repos.safe, '.codeweb', f), 'utf8');
    same(a, b, f);
  }
});

test('SEC-12: brief counts test dirs and roles named after prototype members', { skip }, () => {
  const out = {};
  for (const mode of ['evil', 'safe']) {
    const r = runNode(script('brief.mjs'), [join(repos[mode], '.codeweb', 'graph.json'), '--json']);
    assert.equal(r.status, 0, `${mode}: brief exits 0\n${r.stderr}`);
    out[mode] = r.stdout;
  }
  same(out.evil, out.safe, 'brief --json');
  const brief = JSON.parse(out.evil);
  assert.match(JSON.stringify(brief), /"__proto__"/, 'the __proto__ test dir is listed');
});

test('SEC-12: ci-gate passes a benign change in a repo with prototype-named dirs', { skip }, () => {
  const out = {};
  for (const mode of ['evil', 'safe']) {
    const repo = repos[mode];
    const base = git(repo, 'rev-parse', 'HEAD');
    const md = join(ROOT, `gate-${mode}.md`);
    writeTree(repo, changeFiles(mode));
    try {
      const r = runNode(script('ci-gate.mjs'), ['--base', base, '--repo', repo, '--md', md]);
      assert.equal(r.status, 0, `${mode}: gate must pass (exit 0)\nstdout:\n${r.stdout}\nstderr:\n${r.stderr}`);
      out[mode] = r.stdout + readFileSync(md, 'utf8');
    } finally {
      git(repo, 'clean', '-fdq', '-e', '.codeweb'); // later tests read the committed tree's map
    }
  }
  same(out.evil, out.safe, 'ci-gate stdout + --md comment');
});

const INIT = { jsonrpc: '2.0', id: 0, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '0' } } };
function mcpCalls(graph, mode, calls) {
  const N = (s) => (mode === 'evil' ? s : PAIRS.reduce((t, [e, x]) => t.split(e).join(x), s));
  const msgs = [INIT, ...calls.map(([name, args], i) => ({
    jsonrpc: '2.0', id: i + 1, method: 'tools/call',
    params: { name, arguments: Object.fromEntries(Object.entries({ graph, ...args }).map(([k, v]) => [k, k === 'graph' ? v : N(v)])) },
  }))];
  // cwd = the checkout, as runNode does: codeweb_fitness {} falls back to codeweb.rules.json in cwd,
  // and the repo's own rules file is the one this test has always exercised (QA-21).
  const r = spawnSync(process.execPath, [script('mcp-server.mjs')], {
    cwd: PLUGIN_ROOT, encoding: 'utf8', input: msgs.map((m) => JSON.stringify(m)).join('\n') + '\n', maxBuffer: 1 << 28,
    env: { ...process.env, ...MCP_ALLOW_TMP },
  });
  const byId = new Map(r.stdout.split('\n').filter(Boolean).map((l) => JSON.parse(l)).map((m) => [m.id, m]));
  return calls.map((_, i) => byId.get(i + 1));
}

test('SEC-12: MCP query tools answer for symbols named after prototype members', { skip }, () => {
  const calls = [];
  for (const sym of ['__proto__', 'toString', 'hasOwnProperty', 'valueOf', 'prototype', 'helper']) {
    for (const tool of ['codeweb_callers', 'codeweb_callees', 'codeweb_impact', 'codeweb_tests', 'codeweb_explain', 'codeweb_context']) {
      calls.push([tool, { symbol: sym }]);
    }
    calls.push(['codeweb_find', { query: sym }]);
  }
  for (const tool of ['codeweb_brief', 'codeweb_risk', 'codeweb_hotspots', 'codeweb_deadcode', 'codeweb_orphans', 'codeweb_cycles',
    'codeweb_reading_order', 'codeweb_fitness', 'codeweb_campaign', 'codeweb_break_cycles', 'codeweb_stats']) calls.push([tool, {}]);
  calls.push(['codeweb_dependents', { symbol: '__proto__.js' }]);
  calls.push(['codeweb_find_similar', { body: 'function x() { return toString() + hasOwnProperty(); }' }]);
  calls.push(['codeweb_placement', { calls: 'toString,hasOwnProperty' }]);
  calls.push(['codeweb_simulate', { delete: 'toString' }]);
  calls.push(['codeweb_review', { changed: '__proto__.js,__proto__/__proto__.js' }]);
  const out = {};
  for (const mode of ['evil', 'safe']) out[mode] = mcpCalls(join(repos[mode], '.codeweb', 'graph.json'), mode, calls);
  calls.forEach(([tool, args], i) => {
    const e = out.evil[i], s = out.safe[i];
    const what = `${tool} ${JSON.stringify(args)}`;
    assert.ok(e && e.result, `${what}: evil side answers with a result (${JSON.stringify(e)?.slice(0, 300)})`);
    assert.ok(!e.result.isError, `${what}: evil side is not an error: ${JSON.stringify(e.result).slice(0, 500)}`);
    // find tokenizes and stems the query (toString -> "to"+"str"), which the renamed twin cannot
    // mirror; it is checked directly below instead.
    if (tool !== 'codeweb_find') same(JSON.stringify(e.result), JSON.stringify(s.result), what);
  });
  calls.forEach(([tool, args], i) => {
    if (tool !== 'codeweb_find') return;
    const payload = JSON.parse(out.evil[i].result.content[0].text);
    assert.equal(payload.results[0]?.label, args.query, `find "${args.query}" ranks the symbol of that name first`);
    assert.doesNotMatch(JSON.stringify(payload), /native code|\[object Object\]|NaN/, `find "${args.query}" has no prototype garbage`);
  });
  // spot checks that the right nodes came back, not just matching garbage
  const answer = (tool, sym) => JSON.stringify(out.evil[calls.findIndex(([t, a]) => t === tool && a.symbol === sym)].result);
  assert.match(answer('codeweb_callers', 'toString'), /__proto__\.js:hasOwnProperty/, 'hasOwnProperty calls toString');
  assert.match(answer('codeweb_callers', 'hasOwnProperty'), /__proto__\.js:valueOf/, 'valueOf calls hasOwnProperty');
  assert.match(answer('codeweb_callees', '__proto__'), /inner___proto__/, '__proto__ calls inner___proto__');
  assert.match(answer('codeweb_tests', '__proto__'), /__proto__\/__proto__\.test\.js/, 'the test exercises __proto__');
  assert.match(answer('codeweb_tests', 'prototype'), /prototype\/prototype\.test\.js/, 'the test exercises prototype');
});

// ---- units for dictionaries the fixture cannot reach on its own ----------------------------------

test('SEC-12: the brief renders no inherited narration note for a domain named constructor or __proto__', async () => {
  const { renderBrief } = await import('../scripts/lib/brief-core.mjs');
  const brief = {
    target: 't', size: { symbols: 2, files: 2, domains: 3 }, languages: ['javascript'],
    domains: [{ name: 'constructor', nodes: 1, summary: 's' }, { name: '__proto__', nodes: 1, summary: 's' }, { name: 'lib', nodes: 1, summary: 's' }],
    loadBearing: [], entryPoints: [], tests: { symbols: 0, dirs: [] }, findings: { duplications: 0, cycles: 0, orphanCandidates: 0 },
    narration: JSON.parse('{"domains":{"lib":"shared helpers"},"symbols":{}}'), // as loaded from narration.json
  };
  const text = renderBrief(brief);
  assert.match(text, /- lib \(1\): s — shared helpers \[agent-written\]/);
  assert.match(text, /- constructor \(1\): s\n/, 'no note for constructor');
  assert.match(text, /- __proto__ \(1\): s\n/, 'no note for __proto__');
  assert.doesNotMatch(text, /native code|\[object Object\]/);
});

test('SEC-12: churn counts a git path named __proto__', { skip }, async () => {
  const { churnFromGit } = await import('../scripts/lib/churn.mjs');
  const repo = join(ROOT, 'churn');
  // computed key: a literal `'__proto__': …` would set the object's prototype, not a property
  writeTree(repo, { ['__proto__']: 'x\n', 'constructor': 'y\n', 'a.js': 'export const a = 1;\n' });
  git(repo, 'init', '-q');
  const id = fixtureGitIdentity();
  git(repo, '-c', `user.email=${id.email}`, '-c', `user.name=${id.name}`, '-c', 'commit.gpgsign=false', 'add', '-A');
  git(repo, '-c', `user.email=${id.email}`, '-c', `user.name=${id.name}`, '-c', 'commit.gpgsign=false', 'commit', '-q', '-m', 'one');
  const counts = churnFromGit(repo);
  assert.ok(Object.hasOwn(counts, '__proto__'), `the __proto__ path is an own key: ${JSON.stringify(counts)}`);
  assert.equal(counts['__proto__'], 1);
  assert.equal(counts.constructor, 1);
  assert.equal(JSON.parse(JSON.stringify(counts))['__proto__'], 1, 'and survives serialization (the churn cache)');
});

test('SEC-12: extraction analysis keeps diagnostics of a file keyed __proto__', async () => {
  const { extractionAnalysis } = await import('../scripts/lib/analysis-completeness.mjs');
  const a = extractionAnalysis([{ count: 1, file: '__proto__', index: [['c', 1, 'e']], diagnostics: [] },
    { count: 1, file: 'constructor', index: [['c', 2, 'e']], diagnostics: [] }]);
  assert.deepEqual(Object.keys(a.files), ['__proto__', 'constructor']);
  assert.deepEqual(a.files['__proto__'], [['c', 1, 'e']]);
});

// The report's inline script: extract the shipped code and run it against stubs.
const TEMPLATE = readFileSync(script('report-template.html'), 'utf8');
function templateFn(name) {
  const start = TEMPLATE.indexOf('function ' + name + '(');
  assert.ok(start >= 0, `template defines ${name}()`);
  let depth = 0, i = TEMPLATE.indexOf('{', start);
  for (; i < TEMPLATE.length; i++) {
    if (TEMPLATE[i] === '{') depth++;
    else if (TEMPLATE[i] === '}' && --depth === 0) { i++; break; }
  }
  return TEMPLATE.slice(start, i);
}
const DOMAINS = ['__proto__', 'constructor', 'toString', 'lib'];

test('SEC-12: report colour slots are assigned to domains named after prototype members', () => {
  const decl = TEMPLATE.slice(TEMPLATE.indexOf('  var domSlot ='), TEMPLATE.indexOf('// ---------- active scope'));
  const assign = /domainNames\.forEach\(function \(nm, i\) \{ if \(!\(nm in domSlot\)\)[^\n]*/.exec(TEMPLATE)[0];
  const ctx = vm.createContext({ domainNames: DOMAINS });
  vm.runInContext(decl + '\n' + assign, ctx);
  assert.deepEqual(DOMAINS.map((d) => ctx.colorOf(d)), ['var(--n0)', 'var(--n1)', 'var(--n2)', 'var(--n3)']);
  assert.equal(ctx.colorOf('valueOf'), 'var(--nX)', 'an unknown domain gets the neutral colour');
});

test('SEC-12: the report coupling matrix counts edges between domains named after prototype members', () => {
  const v = { innerHTML: '', querySelectorAll: () => [] };
  const nodes = DOMAINS.map((d) => ({ id: d + ':f', label: 'f', domain: d }));
  const ctx = vm.createContext({
    document: { getElementById: () => v }, domainNames: DOMAINS, esc: (s) => String(s),
    nodeById: new Map(nodes.map((n) => [n.id, n])),
    AE: [{ from: '__proto__:f', to: 'constructor:f' }, { from: 'constructor:f', to: 'toString:f' }, { from: 'toString:f', to: '__proto__:f' }],
  });
  vm.runInContext(templateFn('renderMatrix'), ctx);
  ctx.renderMatrix();
  assert.match(v.innerHTML, /data-a="0" data-b="1">1</, '__proto__ -> constructor');
  assert.match(v.innerHTML, /data-a="1" data-b="2">1</, 'constructor -> toString');
  assert.match(v.innerHTML, /data-a="2" data-b="0">1</, 'toString -> __proto__');
});

test('SEC-12: the report graph layout places symbols of domains named after prototype members', () => {
  const nodes = DOMAINS.flatMap((d) => [{ id: d + ':a', domain: d, sym: true }, { id: d + ':b', domain: d, sym: true }]);
  const ctx = vm.createContext({
    W: null, lastPos: new Map(DOMAINS.map((d) => ['d:' + d, { x: 10, y: 20 }])),
    buildW: () => ({ nodes, edges: [], idx: new Map() }), gFit() {}, gStart() {}, Math,
  });
  vm.runInContext(templateFn('gLayout'), ctx);
  ctx.gLayout();
  for (const nd of nodes) assert.ok(Number.isFinite(nd.x) && Number.isFinite(nd.y), `${nd.id} has a finite position (${nd.x}, ${nd.y})`);
  assert.deepEqual([nodes[0].x, nodes[0].y], [10, 20], 'the first symbol of a domain seeds on its bubble');
});
