import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  buildLedgerRow,
  fetchJson,
  fetchLedgerSources,
  killCriteriaProgress,
  parseAcquisitionLedger,
  readKillCriteria,
  unmeasuredStreak,
  parseNpmDownloadsRange,
  renderAcquisitionSvg,
} from '../scripts/render-acquisition.mjs';
import { PLUGIN_ROOT } from './helpers.mjs';

test('acquisition ledger parser keeps valid npm snapshots, de-duplicates dates, and skips torn rows', () => {
  const rows = parseAcquisitionLedger([
    '{"at":"2026-07-20","npmWeeklyDownloads":12,"npmPeriodStart":"2026-07-11","npmPeriodEnd":"2026-07-17"}',
    '{"at":"2026-07-20","npmWeeklyDownloads":15,"npmPeriodStart":"2026-07-11","npmPeriodEnd":"2026-07-17"}',
    '{"at":"2026-07-27","npmWeeklyDownloads":310}',
    '{"at":"bad","npmWeeklyDownloads":99}',
    '{"at":"2026-08-03","npmWeeklyDownloads":',
  ].join('\n'));
  assert.deepEqual(rows, [
    { at: '2026-07-20', downloads: 15, periodStart: '2026-07-11', periodEnd: '2026-07-17' },
    { at: '2026-07-27', downloads: 310, periodStart: null, periodEnd: null },
  ]);
});

test('npm range parser keeps valid daily values, de-duplicates dates, and skips invalid rows', () => {
  const rows = parseNpmDownloadsRange(JSON.stringify({
    downloads: [
      { day: '2026-07-19', downloads: 143 },
      { day: '2026-07-20', downloads: 8 },
      { day: '2026-07-20', downloads: 9 },
      { day: 'bad', downloads: 99 },
      { day: '2026-07-21', downloads: -1 },
    ],
  }));
  assert.deepEqual(rows, [
    { day: '2026-07-19', downloads: 143 },
    { day: '2026-07-20', downloads: 9 },
  ]);
  assert.deepEqual(parseNpmDownloadsRange('{'), []);
});

test('acquisition SVG is a mobile-readable line chart with honest source and cutoff metadata', () => {
  const svg = renderAcquisitionSvg([
    { day: '2026-07-18', downloads: 100 },
    { day: '2026-07-19', downloads: 143 },
    { day: '2026-07-20', downloads: 8 },
    { day: '2026-07-21', downloads: 4 },
    { day: '2026-07-22', downloads: 3 },
    { day: '2026-07-23', downloads: 117 },
    { day: '2026-07-24', downloads: 35 },
    { day: '2026-07-25', downloads: 266 },
  ], { capturedAt: '2026-07-28' });
  assert.match(svg, /aria-labelledby="title desc"/);
  assert.match(svg, /viewBox="0 0 840 600"/);
  assert.match(svg, /<polyline/);
  assert.match(svg, />576<\/text>/, 'the large value is the latest seven completed days');
  assert.match(svg, />weekly downloads<\/text>/);
  assert.match(svg, /@ghostlygawd\/codeweb · daily trend/);
  assert.doesNotMatch(svg, />daily downloads<\/text>/);
  assert.match(svg, /downloads · last 7 completed days/);
  assert.match(svg, /676 downloads across 8 completed days shown/);
  assert.match(svg, /Data period: 2026-07-18 to 2026-07-25/);
  assert.match(svg, /Captured 2026-07-28/);
  assert.match(svg, /package retrievals, not users/);
  assert.match(svg, /npm's public downloads range API/);
  assert.doesNotMatch(svg, /\brx="/, 'the generated chart follows the square-corner brand rule');
});

test('README keeps the npm download chart off its first screen (PRD-23)', () => {
  // About 70 retrievals a week is negative social proof under the install command. The chart
  // stays generated and reachable from the unlisted downloads page, not from the README.
  const readme = readFileSync(join(PLUGIN_ROOT, 'README.md'), 'utf8');
  assert.match(readme, /assets\/brand\/proof-strip\.svg/);
  assert.match(readme, /Try_it_with_npx/);
  assert.equal(readme.match(/npm-downloads\.svg/g)?.length ?? 0, 0, 'the README embeds no download chart');
  assert.ok(existsSync(join(PLUGIN_ROOT, 'site', 'content', 'downloads.html')), 'the downloads page stays');
});

test('proof-strip claims carry existing evidence paths and obey the brand shape rule', () => {
  const proof = readFileSync(join(PLUGIN_ROOT, 'assets', 'brand', 'proof-strip.svg'), 'utf8');
  const sources = [
    'bench/experiments/efficiency-pilot.reps5-v090.json',
    // CHARTER R4: the oracle-ab and correctness-query panels were withdrawn until re-measured.
    'bench/results/determinism.json',
    'bench/results/detection-accuracy.json',
  ];
  for (const source of sources) {
    assert.match(proof, new RegExp(source.replaceAll('.', '\\.')));
    assert.ok(existsSync(join(PLUGIN_ROOT, source)), `missing proof-strip source ${source}`);
  }
  assert.doesNotMatch(proof, /\brx="/);
  assert.doesNotMatch(proof, /<circle|<ellipse/);
});

// ---- T11.2 (PRD-02, PRD-22): the ledger row's demand fields, computed from public payloads ----
// Fixtures are trimmed copies of the shapes GitHub search, the npm downloads API and the npm
// registry document return. Repo and login names are invented.

const SELF = 'codeweb-hq/codeweb';
const npmWeek = { downloads: 64, start: '2026-11-16', end: '2026-11-22', package: '@ghostlygawd/codeweb' };
const registryDoc = (publishes) => ({
  time: { created: '2026-07-13T00:00:00.000Z', modified: '2026-11-20T09:00:00.000Z', ...publishes },
});
const issueItem = (login, extra = {}) => ({
  user: { login, type: 'User' },
  author_association: 'NONE',
  state: 'closed',
  state_reason: 'completed',
  labels: [],
  ...extra,
});
const codeItem = (fullName, path) => ({ path, repository: { full_name: fullName } });

test('npmNonReleaseWeek keeps the weekly count only when no version was published in its window', () => {
  const quiet = buildLedgerRow({
    at: '2026-11-23', repository: SELF, npm: npmWeek,
    registry: registryDoc({ '0.16.0': '2026-10-02T13:40:45.438Z' }),
  });
  assert.equal(quiet.npmReleaseWeek, false);
  assert.equal(quiet.npmNonReleaseWeek, 64);
  assert.equal(quiet.npmWeeklyDownloads, 64, 'the raw total is still recorded');

  // `modified` falls inside the window, but it is not a publish and must not count as one.
  const spike = buildLedgerRow({
    at: '2026-11-23', repository: SELF, npm: { ...npmWeek, downloads: 300 },
    registry: registryDoc({ '0.16.0': '2026-10-02T13:40:45.438Z', '0.17.0': '2026-11-22T23:59:00.000Z' }),
  });
  assert.equal(spike.npmReleaseWeek, true);
  assert.equal(spike.npmNonReleaseWeek, null, 'a release-spike week is not read as demand');

  const unknown = buildLedgerRow({ at: '2026-11-23', repository: SELF, npm: npmWeek, registry: {} });
  assert.equal(unknown.npmReleaseWeek, null, 'no registry document means not measured, not "no release"');
  assert.equal(unknown.npmNonReleaseWeek, null);
});

test('externalIssueAuthors counts distinct outside issue authors and drops maintainers, bots and spam', () => {
  const row = buildLedgerRow({
    at: '2026-11-23', repository: SELF, maintainers: ['team-bot'],
    issueSearch: {
      total_count: 9,
      items: [
        issueItem('outside-dev'),
        issueItem('outside-dev', { state: 'open', state_reason: null }), // same author twice
        issueItem('second-user', { state: 'open', state_reason: null }),
        issueItem('the-owner', { author_association: 'OWNER' }),
        issueItem('a-collaborator', { author_association: 'COLLABORATOR' }),
        issueItem('Team-Bot', { author_association: 'CONTRIBUTOR' }), // listed maintainer, any case
        issueItem('renovate[bot]', { user: { login: 'renovate[bot]', type: 'Bot' } }),
        issueItem('spam-account', { state_reason: 'not_planned' }),
        issueItem('labelled-spam', { labels: [{ name: 'spam' }] }),
      ],
    },
  });
  assert.equal(row.externalIssueAuthors, 2);
});

test('externalIssueAuthors is null when the issue search did not answer', () => {
  assert.equal(buildLedgerRow({ at: '2026-11-23', repository: SELF, issueSearch: {} }).externalIssueAuthors, null);
});

test('externalConfigRefs counts outside repos that configure codeweb, never this repo or directory mentions', () => {
  const row = buildLedgerRow({
    at: '2026-11-23', repository: SELF,
    gateSearch: {
      total_count: 3,
      items: [
        codeItem('codeweb-hq/codeweb', '.github/workflows/codeweb-gate.yml'), // this repo (PRD-22)
        codeItem('GhostlyGawd/codeweb', '.github/workflows/codeweb-gate.yml'), // its old name
        codeItem('acme/api', '.github/workflows/pr.yml'),
      ],
    },
    configSearch: {
      total_count: 7,
      items: [
        codeItem('acme/api', '.mcp.json'), // already counted through the gate
        codeItem('beta/app', '.cursor/mcp.json'),
        codeItem('gamma/lib', 'package.json'),
        codeItem('delta/svc', '.claude/settings.json'),
        codeItem('scraper/list', 'r/GhostlyGawd/codeweb/index.html'),
        codeItem('catalog/tools', 'data/toolsets/ghostlygawd-codeweb/versions/0.15.0/manifest.json'),
        codeItem('Codeweb-HQ/Codeweb', '.mcp.json'), // this repo, different case
        { path: '.mcp.json', repository: { full_name: 'someone/codeweb-fork', fork: true } }, // a fork
        codeItem('epsilon/x', '.claude/settings.backup.json'), // not a settings file Claude reads
      ],
    },
  });
  assert.equal(row.gateReposExternal, 1);
  assert.equal(row.externalConfigRefs, 4, 'acme, beta, gamma, delta: the union of gate and config repos');
});

test('externalConfigRefs is null unless both code searches answered', () => {
  const row = buildLedgerRow({
    at: '2026-11-23', repository: SELF,
    gateSearch: { total_count: 0, items: [] },
    configSearch: {},
  });
  assert.equal(row.gateReposExternal, 0);
  assert.equal(row.externalConfigRefs, null, 'half a search is not a measurement');
});

test('openIssues comes from an issues-only search, not open_issues_count, which includes pull requests', () => {
  const row = buildLedgerRow({
    at: '2026-11-23', repository: SELF,
    repo: { stargazers_count: 0, forks_count: 0, open_issues_count: 6 },
    openIssueSearch: { total_count: 1, items: [] },
  });
  assert.equal(row.openIssues, 1);
  assert.equal(row.stars, 0);
  const unanswered = buildLedgerRow({ at: '2026-11-23', repository: SELF, repo: { open_issues_count: 6 } });
  assert.equal(unanswered.openIssues, null, 'the PR-inflated count is never used as a fallback');
});

test('unmeasuredStreak reports a demand field that has been null for two weeks running', () => {
  const rows = [
    { at: '2026-11-16', gateReposExternal: 0, externalConfigRefs: 0, externalIssueAuthors: 1 },
    { at: '2026-11-23', gateReposExternal: null, externalConfigRefs: null, externalIssueAuthors: 1 },
    { at: '2026-11-30', gateReposExternal: null, externalConfigRefs: 0, externalIssueAuthors: 1 },
  ];
  assert.deepEqual(unmeasuredStreak(rows), ['gateReposExternal']);
  assert.deepEqual(unmeasuredStreak(rows.slice(0, 2)), [], 'one null week warns; it does not fail');
  // Rows written before a field existed are not "unmeasured" weeks of it.
  const firstWeek = [
    { at: '2026-11-23', npmWeeklyDownloads: 89, gateReposExternal: 0 },
    { at: '2026-11-30', gateReposExternal: 0, externalConfigRefs: null, externalIssueAuthors: 1 },
  ];
  assert.deepEqual(unmeasuredStreak(firstWeek), [], 'a pre-field row does not start a streak');
});

test('kill-criteria progress reads the charter numbers and the latest measured row', () => {
  const charterText = [
    '## Market kill criteria',
    '**Deadline: 2027-02-28.**',
    '1. **At least 25 external repos with the gate or MCP configured** (`externalConfigRefs`).',
    '2. **At least 5 external issue authors** (`externalIssueAuthors`).',
  ].join('\n');
  const criteria = readKillCriteria(charterText);
  assert.deepEqual(criteria, { deadline: '2027-02-28', externalRepos: 25, externalIssueAuthors: 5 });

  const rows = [
    { at: '2026-11-23', npmWeeklyDownloads: 89, externalConfigRefs: 2, externalIssueAuthors: 1, npmReleaseWeek: false, npmNonReleaseWeek: 89 },
    { at: '2026-11-30', npmWeeklyDownloads: 300, externalConfigRefs: null, externalIssueAuthors: 3, npmReleaseWeek: true, npmNonReleaseWeek: null },
  ];
  const before = killCriteriaProgress(rows, criteria, { today: '2026-11-30' });
  assert.equal(before.status, 'running');
  assert.equal(before.daysLeft, 90);
  assert.match(before.text, /external repos configured: 2 \/ 25 \(as of 2026-11-23\)/,
    'a null week falls back to the last measured value and says when it was measured');
  assert.match(before.text, /external issue authors: 3 \/ 5 \(as of 2026-11-30\)/);
  assert.match(before.text, /2027-02-28/);
  assert.match(before.text, /2026-11-30 .*300.*release week/, 'the recent-rows table marks release weeks');

  assert.equal(killCriteriaProgress(rows, criteria, { today: '2027-03-01' }).status, 'tripped');
  const met = [{ at: '2027-02-27', externalConfigRefs: 25, externalIssueAuthors: 5 }];
  assert.equal(killCriteriaProgress(met, criteria, { today: '2027-03-01' }).status, 'met');
  assert.equal(killCriteriaProgress([], criteria, { today: '2027-03-01' }).status, 'tripped',
    'an unmeasured criterion on the deadline counts as unmet');
});

test('weekly vitals print kill-criteria progress even when an earlier vital failed', () => {
  const wf = readFileSync(join(PLUGIN_ROOT, '.github', 'workflows', 'weekly-vitals.yml'), 'utf8');
  const step = wf.slice(wf.indexOf('render-acquisition.mjs progress') - 200);
  assert.match(wf, /node scripts\/render-acquisition\.mjs progress/);
  assert.match(step, /if: always\(\)/);
});

test('the ledger workflow records the new demand fields from public read-only sources', () => {
  const wf = readFileSync(join(PLUGIN_ROOT, '.github', 'workflows', 'acquisition-ledger.yml'), 'utf8');
  assert.match(wf, /render-acquisition\.mjs snapshot/, 'the row is fetched and built by the tested functions');
  assert.match(wf, /LEDGER_MAINTAINERS: [^\n]*\bGhostlyGawd\b/,
    'the human maintainer is listed: an org-owned repo with no public members never shows them as OWNER');
  assert.match(wf, /LEDGER_MAINTAINERS: [^\n]*\brhen-bot\b/);
  assert.match(wf, /render-acquisition\.mjs check-measured/, 'a two-week null fails the job');
  assert.doesNotMatch(wf, /\$\{\{\s*github\.token\s*\}\}'?\s*'https:\/\/api/, 'no token interpolated into a script line');
});

test('weekly vitals run after the ledger workflow completes, so they read the fresh row', () => {
  const wf = readFileSync(join(PLUGIN_ROOT, '.github', 'workflows', 'weekly-vitals.yml'), 'utf8');
  assert.match(wf, /workflow_run:\s*\n\s*workflows: \[['"]?acquisition ledger['"]?\]\s*\n\s*types: \[completed\]/);
});

// ---- fetching: retries on rate limits, named causes, spaced searches, no npm credential -------

// A fake fetch that answers from a script of responses and records every request it saw.
function fakeFetch(script) {
  const calls = [];
  const impl = async (url, init = {}) => {
    calls.push({ url: String(url), headers: { ...(init.headers || {}) } });
    const next = typeof script === 'function' ? script(String(url), calls.length) : script.shift();
    if (next instanceof Error) throw next;
    const headers = new Map(Object.entries(next.headers || {}).map(([k, v]) => [k.toLowerCase(), String(v)]));
    return {
      status: next.status,
      ok: next.status >= 200 && next.status < 300,
      headers: { get: (k) => headers.get(k.toLowerCase()) ?? null },
      text: async () => JSON.stringify(next.body ?? {}),
    };
  };
  return { impl, calls };
}

test('fetchJson retries a 429 after Retry-After and returns the payload that finally answers', async () => {
  const { impl, calls } = fakeFetch([
    { status: 429, headers: { 'Retry-After': '7' } },
    { status: 429 },
    { status: 200, body: { total_count: 0, items: [] } },
  ]);
  const slept = [];
  const warnings = [];
  const result = await fetchJson('https://api.github.com/search/code?q=x', {
    label: 'gate adoption search', fetchImpl: impl, sleep: async (ms) => { slept.push(ms); }, warn: (w) => warnings.push(w),
  });
  assert.deepEqual(result.body, { total_count: 0, items: [] });
  assert.equal(result.status, 200);
  assert.equal(calls.length, 3, 'up to three attempts');
  assert.deepEqual(slept, [7000, 60000], 'Retry-After seconds when given, about a minute when not');
  assert.deepEqual(warnings, [], 'a request that recovers does not warn');
});

test('fetchJson gives up after three rate-limited attempts and names the cause', async () => {
  const { impl, calls } = fakeFetch(() => ({ status: 429, headers: { 'Retry-After': '1' } }));
  const warnings = [];
  const result = await fetchJson('https://api.github.com/search/code?q=x', {
    label: 'gate adoption search', fetchImpl: impl, sleep: async () => {}, warn: (w) => warnings.push(w),
  });
  assert.equal(result.body, null, 'an unanswered search is null, never zero');
  assert.equal(calls.length, 3);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /gate adoption search/);
  assert.match(warnings[0], /rate limited/i);
  assert.match(warnings[0], /HTTP 429/);
  assert.doesNotMatch(warnings[0], /CODE_SEARCH_TOKEN/, 'a rate limit is not a credential problem');
});

test('fetchJson retries a 403 only when GitHub says it is a rate limit', async () => {
  const limited = fakeFetch([
    { status: 403, headers: { 'Retry-After': '2' } },
    { status: 200, body: { total_count: 1, items: [] } },
  ]);
  const slept = [];
  const ok = await fetchJson('https://api.github.com/search/code?q=x', {
    label: 's', fetchImpl: limited.impl, sleep: async (ms) => { slept.push(ms); }, warn: () => {},
  });
  assert.equal(ok.body.total_count, 1);
  assert.deepEqual(slept, [2000]);

  const refused = fakeFetch([{ status: 403 }, { status: 200, body: {} }]);
  const warnings = [];
  const no = await fetchJson('https://api.github.com/search/code?q=x', {
    label: 'gate adoption search', fetchImpl: refused.impl, sleep: async () => {}, warn: (w) => warnings.push(w),
  });
  assert.equal(no.body, null);
  assert.equal(refused.calls.length, 1, 'a plain refusal is not retried');
  assert.match(warnings[0], /HTTP 403/);
  assert.match(warnings[0], /CODE_SEARCH_TOKEN/, 'refusals keep the credential advice');
});

test('fetchJson keeps the credential advice for 401 and 422, and survives a transport failure', async () => {
  for (const status of [401, 422]) {
    const warnings = [];
    const { calls, impl } = fakeFetch([{ status }]);
    await fetchJson('https://api.github.com/search/code?q=x', { label: 's', fetchImpl: impl, sleep: async () => {}, warn: (w) => warnings.push(w) });
    assert.equal(calls.length, 1);
    assert.match(warnings[0], new RegExp(`HTTP ${status}.*CODE_SEARCH_TOKEN`));
  }
  const warnings = [];
  const { impl } = fakeFetch(() => new Error('ECONNRESET'));
  const result = await fetchJson('https://api.npmjs.org/x', { label: 'npm', fetchImpl: impl, sleep: async () => {}, warn: (w) => warnings.push(w) });
  assert.equal(result.body, null);
  assert.match(warnings[0], /npm.*(network|transport)/i);
});

test('fetchLedgerSources spaces the searches, routes tokens, and never sends a credential to npm', async () => {
  let clock = 0;
  const { impl, calls } = fakeFetch(() => ({ status: 200, body: { total_count: 0, items: [] } }));
  const at = [];
  const wrapped = async (url, init) => { at.push({ url: String(url), t: clock }); return impl(url, init); };
  const sources = await fetchLedgerSources({
    repository: 'codeweb-hq/codeweb', searchToken: 'SEARCH', defaultToken: 'DEFAULT',
    fetchImpl: wrapped, sleep: async (ms) => { clock += ms; }, warn: () => {},
  });
  for (const key of ['npm', 'registry', 'repo', 'openIssueSearch', 'issueSearch', 'gateSearch', 'configSearch']) {
    assert.ok(key in sources, `fetched ${key}`);
  }
  const searches = at.filter((c) => /api\.github\.com\/search\//.test(c.url));
  assert.equal(searches.length, 4);
  for (let i = 1; i < searches.length; i += 1) {
    assert.ok(searches[i].t - searches[i - 1].t >= 10000, `searches ${i - 1} and ${i} are spaced at least 10 s apart`);
  }
  for (const c of calls) {
    if (/npmjs\.org/.test(c.url)) assert.equal(c.headers.Authorization, undefined, `npm request sent a credential: ${c.url}`);
    else if (/search\/code/.test(c.url)) assert.equal(c.headers.Authorization, 'Bearer SEARCH');
    else assert.equal(c.headers.Authorization, 'Bearer DEFAULT');
  }
  const code = calls.filter((c) => /search\/code/.test(c.url)).map((c) => decodeURIComponent(c.url));
  assert.ok(code.every((u) => u.includes('-repo:codeweb-hq/codeweb')), 'this repo is excluded by its current name');
  assert.ok(calls.some((c) => decodeURIComponent(c.url).includes('repo:codeweb-hq/codeweb type:issue state:open')),
    'open issues come from an issues-only search');
  assert.ok(calls.some((c) => /registry\.npmjs\.org/.test(c.url)), 'publish dates come from the public registry document');
});

test('fetchJson retries a 403 that names a secondary rate limit only in its body', async () => {
  const { impl, calls } = fakeFetch([
    { status: 403, body: { message: 'You have exceeded a secondary rate limit. Please wait a few minutes.' } },
    { status: 200, body: { total_count: 0, items: [] } },
  ]);
  const slept = [];
  const warnings = [];
  const r = await fetchJson('https://api.github.com/search/code?q=x', {
    label: 'gate adoption search', fetchImpl: impl, sleep: async (ms) => { slept.push(ms); }, warn: (w) => warnings.push(w),
  });
  assert.equal(r.status, 200);
  assert.equal(calls.length, 2, 'retried once');
  assert.equal(slept.length, 1);
  assert.deepEqual(warnings, []);
});

test('fetchJson gives every request an abort signal so a hung request cannot stall the job', async () => {
  let signal;
  const impl = async (url, init = {}) => {
    signal = init.signal;
    return { status: 200, ok: true, headers: { get: () => null }, text: async () => '{}' };
  };
  await fetchJson('https://registry.npmjs.org/x', { fetchImpl: impl, warn: () => {} });
  assert.ok(signal instanceof AbortSignal, 'fetch receives an AbortSignal');
});

test('ledger and vitals jobs carry timeouts, and vitals keep a weekly cron backstop', () => {
  const ledger = readFileSync(join(PLUGIN_ROOT, '.github', 'workflows', 'acquisition-ledger.yml'), 'utf8');
  const vitals = readFileSync(join(PLUGIN_ROOT, '.github', 'workflows', 'weekly-vitals.yml'), 'utf8');
  assert.match(ledger, /snapshot:\s*\n\s*runs-on: ubuntu-latest\s*\n(\s*#[^\n]*\n)*\s*timeout-minutes: \d+/);
  assert.match(vitals, /timeout-minutes: \d+/);
  assert.match(vitals, /schedule:\s*\n\s*- cron:/, 'vitals still run if the ledger workflow is dropped or renamed');
});
