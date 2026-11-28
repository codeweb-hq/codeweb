// T5.6 (CLI-22, SEC-19): every printed or documented npx recipe that launches codeweb names a
// version. An unpinned `npx -y @ghostlygawd/codeweb` resolves npm's `latest` on every agent start,
// so one bad publish reaches every configured editor with no review step.
//
// The pin is the version npm SERVES. In a checkout that is site/data/published-version.json (the
// release workflow's stamp-site moves it only after `npm view` confirms the publish); package.json
// can be ahead of npm, and pinning an unpublished version breaks installs (0.16.1 did). The npm
// tarball ships no site/, so an installed copy pins its own version, which npm served to get there.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { PLUGIN_ROOT, runNode, script, tmpDir, cleanup, writeTree } from './helpers.mjs';
import { clientRecipes, inspectClientConfig, pinnedVersion, packageSpec } from '../scripts/lib/client-setup.mjs';

const published = JSON.parse(readFileSync(join(PLUGIN_ROOT, 'site', 'data', 'published-version.json'), 'utf8')).version;
const spec = `@ghostlygawd/codeweb@${published}`;
const call = (name, args, cwd) => runNode(script(name), args, { cwd, env: { ...process.env, CODEWEB_WS: '' } });

test('t5_6: a checkout pins the stamped published version, an installed copy pins its own version', () => {
  const root = tmpDir('codeweb-pin-');
  try {
    writeTree(root, { 'package.json': JSON.stringify({ name: '@ghostlygawd/codeweb', version: '0.16.1' }) });
    assert.equal(pinnedVersion(root), '0.16.1', 'no site/ (the npm tarball): the running version, which npm served');
    writeTree(root, { 'site/data/published-version.json': '{ "version": "0.16.0" }\n' });
    assert.equal(pinnedVersion(root), '0.16.0', 'a checkout: the version npm serves, never an unpublished package.json');
  } finally { cleanup(root); }
  assert.equal(pinnedVersion(), published);
  assert.equal(packageSpec(), spec);
});

test('t5_6: setup prints pinned recipes and pinned commands for every client', () => {
  const dir = tmpDir('codeweb-pin-setup-');
  try {
    for (const recipe of clientRecipes) {
      assert.ok(recipe.content.includes(spec), `${recipe.id} recipe is pinned: ${recipe.content}`);
      const json = call('setup.mjs', ['--client', recipe.id, '--json'], dir);
      assert.equal(json.status, 0, json.stderr);
      const data = JSON.parse(json.stdout);
      assert.ok(data.recipe.content.includes(spec), recipe.id);
      for (const step of data.steps.filter((s) => /npx/.test(s))) assert.ok(step.includes(`npx -y ${spec} `), step);
      const text = call('setup.mjs', ['--client', recipe.id], dir);
      assert.equal(text.status, 0, text.stderr);
      assert.doesNotMatch(text.stdout, /@ghostlygawd\/codeweb(?![@\w-])/, `${recipe.id}: no unpinned spec in the text output`);
      assert.match(text.stdout, /upgrade/i, `${recipe.id}: says how to move the pin`);
    }
  } finally { cleanup(dir); }
});

test('t5_6: the first-run banner, the no-map error and doctor print pinned commands', () => {
  const dir = tmpDir('codeweb-pin-run-');
  try {
    writeTree(dir, { 'src/a.js': 'export function add(a, b) { return a + b; }\n' });
    const run = call('run.mjs', [join(dir, 'src'), '--out-dir', join(dir, '.codeweb')], dir);
    assert.equal(run.status, 0, run.stderr);
    assert.match(run.stdout, new RegExp(`claude mcp add codeweb -- npx -y -p ${spec.replace(/[.@/]/g, '\\$&')} codeweb-mcp`));
    const noMap = call('query.mjs', ['--callers', 'add'], tmpDir('codeweb-pin-empty-'));
    assert.equal(noMap.status, 2);
    assert.ok(noMap.stderr.includes(`npx -y ${spec} <repo root>`), noMap.stderr);
    const doctor = call('doctor.mjs', ['--json'], tmpDir('codeweb-pin-doc-'));
    const graph = JSON.parse(doctor.stdout).checks.find((c) => c.name === 'graph');
    assert.ok(graph.message.includes(`npx -y ${spec} .`), graph.message);
  } finally { cleanup(dir); }
});

test('t5_6: doctor accepts any pinned recipe and warns, without failing, on an unpinned one', () => {
  for (const recipe of clientRecipes) {
    const older = recipe.content.replace(spec, '@ghostlygawd/codeweb@0.15.0');
    assert.notEqual(older, recipe.content);
    const pinned = inspectClientConfig(recipe, older);
    assert.equal(pinned.status, 'pass', `${recipe.id}: a recipe pinned to an earlier release still passes`);
    assert.equal(pinned.pinned, true);
    const loose = inspectClientConfig(recipe, recipe.content.replace(spec, '@ghostlygawd/codeweb'));
    assert.equal(loose.status, 'pass', `${recipe.id}: the old unpinned recipe still launches the server`);
    assert.equal(loose.pinned, false);
  }
  const dir = tmpDir('codeweb-pin-doctor-');
  try {
    const file = join(dir, '.mcp.json');
    writeFileSync(file, clientRecipes[0].content.replace(spec, '@ghostlygawd/codeweb'));
    const r = call('doctor.mjs', ['--json', '--client', 'claude', '--config', file], dir);
    const pin = JSON.parse(r.stdout).checks.find((c) => c.name === 'pin');
    assert.ok(pin, r.stdout);
    assert.equal(pin.status, 'warn');
    assert.equal(pin.required, false, 'an unpinned recipe is a warning, not a failed doctor run');
    assert.ok(pin.message.includes(spec), 'the warning names the pin to use');
    writeFileSync(file, clientRecipes[0].content);
    const ok = call('doctor.mjs', ['--json', '--client', 'claude', '--config', file], dir);
    assert.equal(JSON.parse(ok.stdout).checks.find((c) => c.name === 'pin'), undefined, 'no warning for a pinned recipe');
  } finally { cleanup(dir); }
});
