// T7.3 (CLI-09): every doctor spelling runs one implementation. On the same state each one returns
// the same verdict (exit code and `.ok`), the same JSON keys, the same checks and the same issues.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { diagnoseSetup } from '../scripts/doctor.mjs';
import { tmpDir, cleanup, runNode, runNodeAsync, script, PLUGIN_ROOT } from './helpers.mjs';

const BIN = join(PLUGIN_ROOT, 'bin', 'codeweb.mjs');
const env = { CODEWEB_WS: '' };

// Each variant: how a user or script spells "doctor", run against `root` from `elsewhere`.
const variants = (root, elsewhere) => [
  ['codeweb <target> --doctor', BIN, [root, '--doctor'], elsewhere],
  ['codeweb --doctor (cwd)', BIN, ['--doctor'], root],
  ['codeweb doctor <target>', BIN, ['doctor', root], elsewhere],
  ['codeweb doctor (cwd)', BIN, ['doctor'], root],
  ['scripts/doctor.mjs <target>', script('doctor.mjs'), [root], elsewhere],
  ['scripts/doctor.mjs (cwd)', script('doctor.mjs'), [], root],
];

const shape = (report) => ({
  ok: report.ok,
  keys: Object.keys(report).sort(),
  graphKeys: Object.keys(report.graph).sort(),
  checks: report.checks?.map((c) => `${c.name}:${c.status}:${c.required}`),
  issues: report.issues?.map((i) => `${i.code}:${i.level}`).sort(),
});

// Variants of one state run in parallel (each spawns the MCP server handshake); states run in order.
async function assertAgree(root, elsewhere, label) {
  const results = await Promise.all(variants(root, elsewhere).map(async ([name, file, args, cwd]) => {
    const [json, text] = await Promise.all([runNodeAsync(file, [...args, '--json'], { cwd, env }), runNodeAsync(file, args, { cwd, env })]);
    let report;
    try { report = JSON.parse(json.stdout); } catch { assert.fail(`${label}: ${name} printed no JSON (exit ${json.status}): ${json.stdout}${json.stderr}`); }
    assert.equal(report.ok, !report.issues.some((i) => i.level === 'error'), `${label}: ${name} ok disagrees with its own issues`);
    return { name, status: json.status, textStatus: text.status, headline: text.stdout.split('\n')[0], shape: shape(report) };
  }));
  const [first, ...rest] = results;
  for (const r of rest) {
    assert.equal(r.status, first.status, `${label}: ${r.name} exit ${r.status}, ${first.name} exit ${first.status}`);
    assert.deepEqual(r.shape, first.shape, `${label}: ${r.name} disagrees with ${first.name}`);
  }
  for (const r of results) {
    assert.equal(r.textStatus, first.status, `${label}: ${r.name} text mode exit differs from JSON mode`);
    assert.equal(r.headline, results[0].headline, `${label}: ${r.name} text verdict differs`);
  }
  // The programmatic entry point returns the same report.
  assert.deepEqual(shape(diagnoseSetup({ cwd: root })), first.shape, `${label}: diagnoseSetup disagrees with the CLI`);
  return first;
}

test('t7_3: every doctor variant returns one verdict and one schema for a fresh, stale, unstamped and missing map', async () => {
  const root = tmpDir('cw-doctor-variants-');
  const elsewhere = tmpDir('cw-doctor-elsewhere-');
  const empty = tmpDir('cw-doctor-empty-');
  try {
    mkdirSync(join(root, 'src'));
    writeFileSync(join(root, 'src', 'a.js'), 'export function add(a, b) { return a + b; }\nexport function twice(x) { return add(x, x); }\n');
    const mapped = runNode(script('run.mjs'), [root], { env });
    assert.equal(mapped.status, 0, mapped.stderr);

    const fresh = await assertAgree(root, elsewhere, 'fresh');
    assert.equal(fresh.status, 0);
    assert.equal(fresh.shape.ok, true);
    for (const key of ['ok', 'installation', 'target', 'graph', 'parsers', 'issues', 'checks', 'editorConnection']) {
      assert.ok(fresh.shape.keys.includes(key), `the unified report has ${key}`);
    }

    writeFileSync(join(root, 'src', 'a.js'), 'export function changed() {}\n');
    const stale = await assertAgree(root, elsewhere, 'stale');
    assert.equal(stale.status, 2, 'a stale map fails every spelling');
    assert.equal(stale.shape.ok, false);
    assert.ok(stale.shape.checks.includes('freshness:fail:true'));
    assert.ok(stale.shape.issues.includes('graph-stale:error'), 'the failing check and its issue agree');

    const gp = join(root, '.codeweb', 'graph.json');
    const g = JSON.parse(readFileSync(gp, 'utf8')); delete g.meta.sources; writeFileSync(gp, JSON.stringify(g));
    const unstamped = await assertAgree(root, elsewhere, 'unstamped');
    assert.equal(unstamped.status, 2, 'unknown freshness fails every spelling');
    assert.ok(unstamped.shape.checks.includes('freshness:unknown:true'));
    assert.ok(unstamped.shape.issues.includes('freshness-unknown:error'));

    const missing = await assertAgree(empty, elsewhere, 'missing');
    assert.equal(missing.status, 2);
    assert.ok(missing.shape.checks.includes('graph:fail:true'));
    assert.ok(missing.shape.issues.includes('graph-missing:error'));
  } finally { cleanup(root); cleanup(elsewhere); cleanup(empty); }
});
