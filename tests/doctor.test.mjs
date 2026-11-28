import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync, readFileSync, statSync, readdirSync, symlinkSync } from 'node:fs';
import { join, delimiter } from 'node:path';
import { diagnoseSetup } from '../scripts/doctor.mjs';
import { tmpDir, cleanup, runNode, script, PLUGIN_ROOT } from './helpers.mjs';

test('ac_24: diagnostics from the installed front door are read-only and name exact missing-map repair arguments', () => {
  const root = tmpDir('cw-doctor-');
  try {
    const r = runNode(join(PLUGIN_ROOT, 'bin/codeweb.mjs'), [root, '--doctor', '--json'], { env: { CODEWEB_WS: '' } });
    assert.equal(r.status, 2, r.stderr);
    const p = JSON.parse(r.stdout);
    assert.equal(p.graph.status, 'missing');
    assert.equal(p.installation.root, PLUGIN_ROOT);
    assert.equal(p.installation.version, JSON.parse(readFileSync(join(PLUGIN_ROOT, 'package.json'), 'utf8')).version);
    assert.equal(p.installation.entrypoint, join(PLUGIN_ROOT, 'bin', 'codeweb.mjs'));
    assert.equal(p.parsers.regex, true);
    assert.equal(p.parsers.probeOnly, true);
    assert.deepEqual(p.issues.find((i) => i.code === 'graph-missing').command, [process.execPath, script('run.mjs'), root]);
    assert.deepEqual(readdirSync(root), [], 'doctor never creates a workspace');
  } finally { cleanup(root); }
});

test('ac_24: diagnostics distinguish stale, unstamped, invalid, and unavailable-source graphs without changing them', () => {
  const root = tmpDir('cw-doctor-states-');
  try {
    const path = join(root, 'graph.json'), file = join(root, 'a.js');
    writeFileSync(file, 'function a() {}');
    const st = statSync(file);
    const g = { meta: { root, engine: 'regex', sources: { 'a.js': { s: st.size, m: Math.round(st.mtimeMs) } } }, nodes: [{ id: 'a.js:a' }], edges: [] };
    writeFileSync(path, JSON.stringify(g));
    let p = diagnoseSetup({ cwd: root, graphPath: path });
    assert.equal(p.graph.freshness, 'unchanged-stamps'); assert.equal(p.ok, true);
    writeFileSync(file, 'function a() { return 42; }');
    p = diagnoseSetup({ cwd: root, graphPath: path });
    assert.equal(p.graph.freshness, 'stale');
    assert.deepEqual(p.issues.find((i) => i.code === 'graph-stale').command, [process.execPath, script('refresh.mjs'), path]);
    assert.equal(readFileSync(path, 'utf8'), JSON.stringify(g));
    delete g.meta.sources; writeFileSync(path, JSON.stringify(g));
    assert.equal(diagnoseSetup({ cwd: root, graphPath: path }).graph.freshness, 'unknown');
    g.meta.root = join(root, 'missing'); writeFileSync(path, JSON.stringify(g));
    assert.equal(diagnoseSetup({ cwd: root, graphPath: path }).issues.find((i) => i.code === 'source-unavailable')?.level, 'error');
    // T7.3: an empty map fails the graph check and carries a matching error issue.
    writeFileSync(path, JSON.stringify({ ...g, meta: { ...g.meta, root }, nodes: [] }));
    p = diagnoseSetup({ cwd: root, graphPath: path });
    assert.equal(p.issues.find((i) => i.code === 'graph-empty')?.level, 'error');
    assert.equal(p.checks.find((c) => c.name === 'graph').status, 'fail');
    assert.equal(p.ok, false);
    writeFileSync(path, '{bad');
    assert.equal(diagnoseSetup({ cwd: root, graphPath: path }).graph.status, 'invalid');
    assert.equal(readFileSync(path, 'utf8'), '{bad');
  } finally { cleanup(root); }
});

test('ac_24: directory discovery and explicit workspace override are visible', () => {
  const root = tmpDir('cw-doctor-discovery-');
  try {
    const ws = join(root, '.codeweb'); mkdirSync(ws);
    const nested = join(root, 'src'); mkdirSync(nested);
    // T7.3: one verdict for every doctor spelling, so the discovered graph carries source stamps.
    writeFileSync(join(nested, 'a.js'), 'function a() {}');
    const st = statSync(join(nested, 'a.js'));
    writeFileSync(join(ws, 'graph.json'), JSON.stringify({ meta: { root, sources: { 'src/a.js': { s: st.size, m: Math.round(st.mtimeMs) } } }, nodes: [{ id: 'a' }], edges: [] }));
    let r = runNode(script('doctor.mjs'), [nested, '--json'], { env: { CODEWEB_WS: '' } });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(JSON.parse(r.stdout).graph.path, join(ws, 'graph.json'));
    r = runNode(script('doctor.mjs'), [nested, '--json'], { env: { CODEWEB_WS: join(root, 'wrong') } });
    assert.equal(r.status, 2);
    assert.equal(JSON.parse(r.stdout).graph.path, join(root, 'wrong', 'graph.json'));
  } finally { cleanup(root); }
});

// T2.5 (CLI-26): doctor names the two most common surprises instead of leaving them to inference:
// a PATH binary from another install, a graph built by another version, and an incomplete map.
test('CLI-26: doctor warns version-skew when the PATH codeweb belongs to another installed version', () => {
  const root = tmpDir('cw-doctor-skew-');
  try {
    const other = join(root, 'global', 'node_modules', '@ghostlygawd', 'codeweb');
    mkdirSync(join(other, 'bin'), { recursive: true });
    writeFileSync(join(other, 'package.json'), JSON.stringify({ name: '@ghostlygawd/codeweb', version: '0.0.1' }));
    writeFileSync(join(other, 'bin', 'codeweb.mjs'), '');
    const binDir = join(root, 'bin'); mkdirSync(binDir);
    symlinkSync(join(other, 'bin', 'codeweb.mjs'), join(binDir, 'codeweb'));
    const env = { CODEWEB_WS: '', PATH: `${binDir}${delimiter}${process.env.PATH}` };
    const j = runNode(join(PLUGIN_ROOT, 'bin/codeweb.mjs'), [root, '--doctor', '--json'], { env });
    const p = JSON.parse(j.stdout);
    assert.equal(p.installation.pathVersions.codeweb, '0.0.1');
    const skew = p.issues.find((i) => i.code === 'version-skew');
    assert.ok(skew, j.stdout);
    assert.equal(skew.level, 'warning');
    assert.match(skew.next, /PATH codeweb is v0\.0\.1/);
    const t = runNode(join(PLUGIN_ROOT, 'bin/codeweb.mjs'), [root, '--doctor'], { env });
    assert.match(t.stdout, /warning version-skew: PATH codeweb is v0\.0\.1/);
  } finally { cleanup(root); }
});

test('CLI-26: doctor flags a graph built by another codeweb or scanner version, and incomplete analysis', () => {
  const root = tmpDir('cw-doctor-graph-');
  try {
    writeFileSync(join(root, 'a.js'), 'export function log(x) { return x; }\n');
    writeFileSync(join(root, 'b.js'), 'export function log(y) { return y; }\n');
    writeFileSync(join(root, 'c.js'), 'function main() {\n  return log(1);\n}\nmain();\n');
    const ws = join(root, '.codeweb');
    assert.equal(runNode(script('run.mjs'), [root, '--out-dir', ws]).status, 0);
    const path = join(ws, 'graph.json');
    let p = diagnoseSetup({ cwd: root, graphPath: path });
    assert.equal(p.graph.codewebVersion, p.installation.version, 'a fresh map records the running version');
    assert.ok(Number.isInteger(p.graph.scannerVersion));
    assert.ok(!p.issues.some((i) => i.code === 'graph-version-skew'), JSON.stringify(p.issues));
    const incomplete = p.issues.find((i) => i.code === 'graph-incomplete');
    assert.ok(incomplete, JSON.stringify(p.issues));
    assert.equal(incomplete.level, 'warning');
    assert.equal(incomplete.diagnosticCount, 1);
    assert.match(incomplete.next, /1 known extraction limit/);
    assert.match(incomplete.next, /graph\.meta\.analysis\.diagnostics/);
    assert.match(incomplete.next, /pre-existing limits do not block gates/i);
    assert.equal(p.ok, true, 'warnings never fail doctor');

    const g = JSON.parse(readFileSync(path, 'utf8'));
    g.meta.codewebVersion = '0.0.1'; g.meta.scannerVersion = 1;
    writeFileSync(path, JSON.stringify(g));
    p = diagnoseSetup({ cwd: root, graphPath: path });
    const skew = p.issues.find((i) => i.code === 'graph-version-skew');
    assert.ok(skew, JSON.stringify(p.issues));
    assert.match(skew.next, /v0\.0\.1/);
    assert.match(skew.next, /scanner 1/);
    assert.deepEqual(skew.command, [process.execPath, script('run.mjs'), root]);
    delete g.meta.codewebVersion; delete g.meta.scannerVersion;
    writeFileSync(path, JSON.stringify(g));
    assert.match(diagnoseSetup({ cwd: root, graphPath: path }).issues.find((i) => i.code === 'graph-version-skew').next, /no recorded codeweb version/);

    // Bare `codeweb doctor` shows the same two warnings as named, non-required checks.
    const r = runNode(script('doctor.mjs'), ['--json'], { cwd: root, env: { CODEWEB_WS: '' } });
    const report = JSON.parse(r.stdout);
    const check = (name) => report.checks.find((c) => c.name === name);
    assert.equal(check('version').status, 'warn');
    assert.equal(check('version').required, false);
    assert.equal(check('analysis').status, 'warn');
    assert.equal(check('analysis').required, false);
    const text = runNode(script('doctor.mjs'), [], { cwd: root, env: { CODEWEB_WS: '' } });
    assert.match(text.stdout, /WARN analysis: 1 known extraction limit/);
    assert.match(text.stdout, /WARN version: /);
  } finally { cleanup(root); }
});
