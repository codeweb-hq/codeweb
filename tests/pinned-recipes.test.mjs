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
    assert.equal(pinnedVersion(root), null, 'a bare scripts/ copy (the evidence runtime) does not throw');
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

// ---- the consistency rule and the release step that moves the pins -----------------------------

test('t5_6: the audit fails an unpinned, floating or unpublished npx recipe on a public surface', async () => {
  const { auditNpxPins } = await import('../scripts/lib/claim-surfaces.mjs');
  const root = tmpDir('codeweb-pin-audit-');
  try {
    writeTree(root, {
      'site/data/published-version.json': '{ "version": "0.16.0" }\n',
      'README.md': 'npx -y @ghostlygawd/codeweb .\n',
      'docs/guides/try.md': 'run `npx @ghostlygawd/codeweb .` first\n',
      'site/data/product.json': JSON.stringify({ llms: { install: ['MCP: `claude mcp add codeweb -- npx -y -p @ghostlygawd/codeweb codeweb-mcp`'] } }),
      'site/content/start.html': '<pre><code>npx --yes @ghostlygawd/codeweb@latest doctor</code></pre>\n',
      'docs/cli.md': 'npx -y --package=@ghostlygawd/codeweb@0.16.1 codeweb-mcp\n',
      'scripts/lib/new-banner.mjs': "console.log('map it: npx -y @ghostlygawd/codeweb .');\n",
    });
    const problems = auditNpxPins(root);
    for (const at of ['README.md:1', 'docs/guides/try.md:1', 'site/data/product.json:1', 'site/content/start.html:1', 'docs/cli.md:1', 'scripts/lib/new-banner.mjs:1']) {
      assert.ok(problems.some((p) => p.startsWith(`${at} `)), `${at} is not reported: ${problems.join('; ') || '(none)'}`);
    }
    assert.ok(problems.every((p) => p.includes('@ghostlygawd/codeweb@0.16.0')), 'each problem names the pin to use');
    assert.ok(problems.find((p) => p.startsWith('docs/cli.md:')).includes('0.16.1'), 'a pin npm does not serve is named');
  } finally { cleanup(root); }
});

test('t5_6: pinned, placeholder and dated-record recipes pass the audit', async () => {
  const { auditNpxPins } = await import('../scripts/lib/claim-surfaces.mjs');
  const root = tmpDir('codeweb-pin-ok-');
  try {
    const loose = 'npx -y @ghostlygawd/codeweb .\n';
    writeTree(root, {
      'site/data/published-version.json': '{ "version": "0.16.0" }\n',
      'README.md': 'npx -y @ghostlygawd/codeweb@0.16.0 .\nclaude mcp add codeweb -- npx -y -p @ghostlygawd/codeweb@0.16.0 codeweb-mcp\nnpm i -g @ghostlygawd/codeweb\n',
      'site/content/start.html': '<code>npx -y @ghostlygawd/codeweb@{{version}} .</code>\n',
      'OPERATOR-ACTIONS.md': 'npm view @ghostlygawd/codeweb@0.16.1 version\n',
      'CHANGELOG.md': loose, 'DECISIONS.md': loose, 'reports/FUNNEL.md': loose, 'tests/x.test.mjs': loose,
      'docs/specs/plan.md': loose, 'docs/product-review-2026-07-20.md': loose, 'docs/changelog.html': loose,
      'assets/screens/run.svg': `<text>${loose}</text>\n`, 'bench/notes.md': loose,
    });
    assert.deepEqual(auditNpxPins(root), []);
  } finally { cleanup(root); }
});

test('t5_6: checkConsistency runs the pin audit', async () => {
  const { checkConsistency } = await import('../scripts/release-utils.mjs');
  const root = tmpDir('codeweb-pin-cc-');
  try {
    for (const rel of ['package.json', '.claude-plugin/plugin.json', 'skills/codebase-anatomy/SKILL.md', 'scripts/mcp-server.mjs',
      'scripts/lib/tool-specs.mjs', 'site/data/product.json', 'site/data/published-version.json', 'CHANGELOG.md']) {
      writeTree(root, { [rel]: readFileSync(join(PLUGIN_ROOT, rel), 'utf8') });
    }
    writeTree(root, { 'docs/guides/new.md': 'npx -y @ghostlygawd/codeweb .\n' });
    const r = checkConsistency(root);
    assert.ok(r.problems.some((p) => p.startsWith('docs/guides/new.md:1 ') && p.includes(spec)), r.problems.join('; '));
  } finally { cleanup(root); }
});

test('t5_6: the real repo pins every npx recipe to the version npm serves', async () => {
  const { auditNpxPins } = await import('../scripts/lib/claim-surfaces.mjs');
  assert.deepEqual(auditNpxPins(PLUGIN_ROOT), []);
});

test('t5_6: stamp-site moves the recipe pins with the stamp, and nothing else', async () => {
  const { auditNpxPins } = await import('../scripts/lib/claim-surfaces.mjs');
  const root = tmpDir('codeweb-pin-stamp-');
  try {
    const marketplace = JSON.stringify({ name: 'codeweb', metadata: { version: '0.17.0' }, plugins: [
      { name: 'codeweb', source: { source: 'npm', package: '@ghostlygawd/codeweb', version: '0.16.0' } }] }, null, 2) + '\n';
    const runbook = 'npm view @ghostlygawd/codeweb@0.16.1 version\n';
    const changelog = 'Fixed `npx -y @ghostlygawd/codeweb@0.16.0 .` on Windows.\n';
    writeTree(root, {
      'site/data/published-version.json': '{ "version": "0.16.0" }\n',
      '.claude-plugin/marketplace.json': marketplace,
      'README.md': 'npx -y @ghostlygawd/codeweb@0.16.0 .\nclaude mcp add codeweb -- npx -y -p @ghostlygawd/codeweb@0.16.0 codeweb-mcp\n',
      'editor/vscode-codeweb/extension.js': 'const tip = `Re-map: npx -y @ghostlygawd/codeweb@0.16.0 .`;\n',
      'OPERATOR-ACTIONS.md': runbook,
      'CHANGELOG.md': changelog,
    });
    const r = runNode(script('release-steps.mjs'), ['stamp-site', '0.17.0', '--root', root, '--npm-latest', '0.17.0']);
    assert.equal(r.status, 0, r.stderr);
    const read = (rel) => readFileSync(join(root, rel), 'utf8');
    assert.equal(read('README.md'), 'npx -y @ghostlygawd/codeweb@0.17.0 .\nclaude mcp add codeweb -- npx -y -p @ghostlygawd/codeweb@0.17.0 codeweb-mcp\n');
    assert.equal(read('editor/vscode-codeweb/extension.js'), 'const tip = `Re-map: npx -y @ghostlygawd/codeweb@0.17.0 .`;\n');
    assert.equal(read('OPERATOR-ACTIONS.md'), runbook, 'an npm view line is not a launch recipe');
    assert.equal(read('CHANGELOG.md'), changelog, 'dated records keep the version they recorded');
    assert.deepEqual(auditNpxPins(root), [], 'after the stamp moves, every recipe agrees with it');
  } finally { cleanup(root); }
});

test('t5_6: the release site job commits the recipe files stamp-site rewrites', () => {
  const release = readFileSync(join(PLUGIN_ROOT, '.github', 'workflows', 'release.yml'), 'utf8');
  const site = release.slice(release.search(/^ {2}site:\s*$/m));
  assert.match(site, /git add -u\b/, 'README and docs recipes moved by stamp-site ride the site commit');
});

test('t5_6: the built start page and its client selector print pinned commands', async () => {
  const out = tmpDir('codeweb-pin-site-');
  try {
    const r = runNode(join(PLUGIN_ROOT, 'site', 'build.mjs'), ['--out', out]);
    assert.equal(r.status, 0, r.stderr);
    for (const page of ['start.html', 'index.html', 'llms.txt']) {
      const text = readFileSync(join(out, page), 'utf8');
      assert.doesNotMatch(text, /npx\s+(?:-y\s+)?(?:-p\s+)?@ghostlygawd\/codeweb(?![@\w-])/, `${page} has an unpinned recipe`);
    }
    const start = readFileSync(join(out, 'start.html'), 'utf8');
    assert.ok(start.includes(`<code id="setup-command">npx -y ${spec} setup --client claude</code>`), 'the setup command is pinned');
    assert.ok(start.includes(`data-package="${spec}"`), 'the selector carries the pinned spec for setup.js');
  } finally { cleanup(out); }
});
