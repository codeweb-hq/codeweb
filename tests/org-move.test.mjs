// T5.1 (UX-06, OPS-29, CLI-31, SEC-24, PRD-07): the repo lives at codeweb-hq/codeweb, and no
// public surface may send a reader, an installer or a CI pin through the old owner's name.
//
// The regression class: the org move left 225+ `GhostlyGawd/codeweb` links, install commands and
// `uses:` pins that work only through GitHub's rename redirect. That redirect stops the day a
// `codeweb` repo appears under the old account (a fork is enough), and then installs and Action
// pins resolve to whatever that repo holds. The consistency gate now fails on the old org
// strings anywhere in the repo, except dated records and personal identity links.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { PLUGIN_ROOT, tmpDir, cleanup, writeTree } from './helpers.mjs';
import { checkConsistency, rollChangelog } from '../scripts/release-utils.mjs';
import { OLD_ORG_RE, auditOldOrg } from '../scripts/lib/claim-surfaces.mjs';

const read = (p) => readFileSync(join(PLUGIN_ROOT, p), 'utf8');

test('t5_1: the old-org pattern catches every form of the old name, and nothing that is still ours', () => {
  for (const s of [
    'https://github.com/GhostlyGawd/codeweb',
    'git clone https://github.com/GhostlyGawd/codeweb.git',
    '/plugin marketplace add GhostlyGawd/codeweb',
    'uses: GhostlyGawd/codeweb/.github/actions/codeweb-gate@v0.16.1',
    'io.github.GhostlyGawd/codeweb',
    'https://ghostlygawd.github.io/codeweb/',
    'https://glama.ai/mcp/servers/GhostlyGawd/codeweb',
  ]) assert.ok(OLD_ORG_RE.test(s), `not caught: ${s}`);
  for (const s of [
    'npx -y @ghostlygawd/codeweb .', // the npm scope stays (ADR-0004)
    'https://registry.npmjs.org/@ghostlygawd%2Fcodeweb',
    'node_modules/@ghostlygawd/codeweb/bin/codeweb.mjs',
    'https://github.com/sponsors/GhostlyGawd', // personal identity
    '"author": "GhostlyGawd (https://github.com/GhostlyGawd)"',
    'Template source: GhostlyGawd/goal-prompts', // a different repo
    'https://github.com/codeweb-hq/codeweb',
  ]) assert.ok(!OLD_ORG_RE.test(s), `wrongly caught: ${s}`);
});

test('t5_1: a planted old URL in site/templates/nav.html or product.json fails the audit', () => {
  const root = tmpDir('codeweb-oldorg-');
  try {
    writeTree(root, {
      'site/templates/nav.html': '<a class="btn" href="https://github.com/GhostlyGawd/codeweb" rel="noopener">GitHub</a>\n',
      'site/data/product.json': JSON.stringify({ repo: 'https://github.com/GhostlyGawd/codeweb' }),
      'docs/ci-gate.md': '      - uses: GhostlyGawd/codeweb/.github/actions/codeweb-gate@v0.16.1\n',
      'scripts/lib/gate-md.mjs': "L.push('[map your repo](https://github.com/GhostlyGawd/codeweb)');\n",
      'reports/submissions/README.md': '| Repository | `https://github.com/GhostlyGawd/codeweb` |\n',
    });
    const problems = auditOldOrg(root);
    for (const rel of ['site/templates/nav.html', 'site/data/product.json', 'docs/ci-gate.md',
      'scripts/lib/gate-md.mjs', 'reports/submissions/README.md']) {
      assert.ok(problems.some((p) => p.startsWith(`${rel}:`)), `${rel} is not audited: ${problems.join('; ') || '(none)'}`);
    }
  } finally { cleanup(root); }
});

test('t5_1: dated records, tests, receipts and personal identity links are exempt', () => {
  const root = tmpDir('codeweb-oldorg-');
  try {
    const old = 'https://github.com/GhostlyGawd/codeweb';
    writeTree(root, {
      'CHANGELOG.md': `[0.16.1]: ${old}/compare/v0.16.0...v0.16.1\n`,
      'docs/changelog-archive.md': `- moved from ${old}\n`,
      'docs/changelog.html': `<a href="${old}/compare/v0.1.0...v0.2.0">0.2.0</a>\n`,
      'reports/SEO.md': `the repo at ${old}\n`,
      'bench/results/run.json': JSON.stringify({ repo: old }),
      'tests/fixture.test.mjs': `codeItem('GhostlyGawd/codeweb', 'x.yml');\n`,
      '.github/FUNDING.yml': 'github: [GhostlyGawd]\n',
      'README.md': 'npx -y @ghostlygawd/codeweb . · [Sponsor](https://github.com/sponsors/GhostlyGawd)\n',
      'package.json': JSON.stringify({ author: 'GhostlyGawd (https://github.com/GhostlyGawd)' }),
    });
    assert.deepEqual(auditOldOrg(root), []);
  } finally { cleanup(root); }
});

test('t5_1: checkConsistency runs the old-org audit', () => {
  const root = tmpDir('codeweb-cc-');
  try {
    for (const rel of ['package.json', '.claude-plugin/plugin.json', 'skills/codebase-anatomy/SKILL.md',
      'scripts/mcp-server.mjs', 'scripts/lib/tool-specs.mjs', 'site/data/product.json', 'CHANGELOG.md']) {
      writeTree(root, { [rel]: read(rel) });
    }
    writeTree(root, { 'site/templates/nav.html': '<a href="https://github.com/GhostlyGawd/codeweb">GitHub</a>\n' });
    const r = checkConsistency(root);
    assert.ok(r.problems.some((p) => p.startsWith('site/templates/nav.html:') && /codeweb-hq/.test(p)),
      `the planted URL is reported with the fix: ${r.problems.join('; ')}`);
  } finally { cleanup(root); }
});

test('t5_1: the real repo carries no old-org string outside the exemptions', () => {
  assert.deepEqual(auditOldOrg(PLUGIN_ROOT), []);
});

test('t5_1 OPS-29: rollChangelog mints link references under the repo package.json names', () => {
  const md = [
    '# Changelog', '', '## [Unreleased]', '', '### Added', '- a thing', '',
    '## [0.1.0] - 2026-01-01', '- initial', '',
    '[Unreleased]: https://github.com/codeweb-hq/codeweb/compare/v0.1.0...HEAD', '',
  ].join('\n');
  const out = rollChangelog(md, '0.2.0', '2026-02-02');
  assert.match(out, /^\[Unreleased\]: https:\/\/github\.com\/codeweb-hq\/codeweb\/compare\/v0\.2\.0\.\.\.HEAD$/m);
  assert.match(out, /^\[0\.2\.0\]: https:\/\/github\.com\/codeweb-hq\/codeweb\/compare\/v0\.1\.0\.\.\.v0\.2\.0$/m);
});

test('t5_1: ADR-0004 records why the npm scope stays @ghostlygawd', () => {
  const adr = read('DECISIONS.md');
  assert.match(adr, /ADR-0004[^\n]*npm scope/i);
  assert.match(adr, /@ghostlygawd/);
});
