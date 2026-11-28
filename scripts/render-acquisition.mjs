#!/usr/bin/env node
// Render completed daily npm downloads as a self-contained SVG, and build the weekly acquisition
// ledger row plus the CHARTER "Market kill criteria" progress report from public payloads.
// Every input is an aggregate public counter or a public search result. No user-level data.
//
//   node scripts/render-acquisition.mjs <npm-range.json> [output.svg]   render the chart
//   node scripts/render-acquisition.mjs snapshot --repo <owner/name> [--ledger <file>]  fetch + append
//   node scripts/render-acquisition.mjs row --dir <dir> --repo <owner/name> [--ledger <file>]
//   node scripts/render-acquisition.mjs check-measured [ledger]          exit 1 on a 2-week null
//   node scripts/render-acquisition.mjs progress [ledger] [charter]      kill-criteria report

import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { sameFile } from './lib/cli.mjs'; // symlink-safe entry guard (CLI-10)

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '..');
const DEFAULT_OUTPUT = resolve(ROOT, 'assets', 'metrics', 'npm-downloads.svg');
const DEFAULT_LEDGER = resolve(ROOT, 'bench', 'acquisition-ledger.jsonl');
const DEFAULT_CHARTER = resolve(ROOT, 'CHARTER.md');
const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/;
const DAY_MS = 86_400_000;

function xml(value) {
  return String(value)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
}

export function parseAcquisitionLedger(text, { limit = 13 } = {}) {
  const bySnapshot = new Map();
  for (const line of String(text).split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      const row = JSON.parse(line);
      const downloads = Number(row.npmWeeklyDownloads);
      if (!ISO_DAY.test(row.at) || !Number.isFinite(downloads) || downloads < 0) continue;
      const periodStart = ISO_DAY.test(row.npmPeriodStart) ? row.npmPeriodStart : null;
      const periodEnd = ISO_DAY.test(row.npmPeriodEnd) ? row.npmPeriodEnd : null;
      bySnapshot.set(row.at, {
        at: row.at,
        downloads,
        periodStart,
        periodEnd,
      });
    } catch {
      // A torn workflow write must not prevent the next complete row from rendering.
    }
  }
  return [...bySnapshot.values()]
    .sort((a, b) => a.at.localeCompare(b.at))
    .slice(-Math.max(1, limit));
}

export function parseNpmDownloadsRange(text, { limit = 60 } = {}) {
  let payload;
  try {
    payload = JSON.parse(String(text));
  } catch {
    return [];
  }

  const byDay = new Map();
  for (const row of Array.isArray(payload?.downloads) ? payload.downloads : []) {
    const downloads = Number(row?.downloads);
    if (!ISO_DAY.test(row?.day) || !Number.isFinite(downloads) || downloads < 0) continue;
    byDay.set(row.day, { day: row.day, downloads });
  }
  return [...byDay.values()]
    .sort((a, b) => a.day.localeCompare(b.day))
    .slice(-Math.max(1, limit));
}

export function renderAcquisitionSvg(rows, { capturedAt = new Date().toISOString().slice(0, 10) } = {}) {
  const safeRows = (Array.isArray(rows) ? rows : [])
    .filter((row) => ISO_DAY.test(row?.day) && Number.isFinite(row?.downloads) && row.downloads >= 0)
    .sort((a, b) => a.day.localeCompare(b.day));
  const width = 840;
  const height = 600;
  const plotX = 74;
  const plotY = 186;
  const plotWidth = 692;
  const plotHeight = 292;
  const plotBottom = plotY + plotHeight;
  const latest = safeRows.at(-1) || null;
  const first = safeRows[0] || null;
  const total = safeRows.reduce((sum, row) => sum + row.downloads, 0);
  const weeklyRows = safeRows.slice(-7);
  const weeklyTotal = weeklyRows.reduce((sum, row) => sum + row.downloads, 0);
  const weeklyValue = weeklyRows.length ? weeklyTotal.toLocaleString('en-US') : '—';
  const weeklyLabel = weeklyRows.length === 7
    ? 'downloads · last 7 completed days'
    : `downloads · ${weeklyRows.length} completed ${weeklyRows.length === 1 ? 'day' : 'days'} available`;
  const max = Math.max(1, ...safeRows.map((row) => row.downloads));
  const yMax = Math.max(50, Math.ceil(max / 50) * 50);
  const points = safeRows.map((row, index) => {
    const x = safeRows.length === 1
      ? plotX + (plotWidth / 2)
      : plotX + ((index / (safeRows.length - 1)) * plotWidth);
    const y = plotBottom - ((row.downloads / yMax) * plotHeight);
    return { ...row, x, y };
  });
  const pointList = points.map((point) => `${point.x.toFixed(1)},${point.y.toFixed(1)}`).join(' ');
  const areaPath = points.length > 1
    ? `M ${points[0].x.toFixed(1)} ${plotBottom} L ${pointList.replaceAll(' ', ' L ')} L ${points.at(-1).x.toFixed(1)} ${plotBottom} Z`
    : '';
  const markers = points.map((point) => {
    const size = point === points.at(-1) ? 14 : 10;
    return `<g><title>${xml(point.day)}: ${point.downloads.toLocaleString('en-US')} downloads</title><rect x="${(point.x - (size / 2)).toFixed(1)}" y="${(point.y - (size / 2)).toFixed(1)}" width="${size}" height="${size}" fill="#C6F24E"/></g>`;
  }).join('\n  ');
  const grid = [0, 1, 2].map((step) => {
    const y = plotY + ((step / 2) * plotHeight);
    const value = Math.round(yMax * (1 - (step / 2)));
    return `<line x1="${plotX}" y1="${y.toFixed(1)}" x2="${plotX + plotWidth}" y2="${y.toFixed(1)}" stroke="#26242C" stroke-dasharray="${step === 2 ? '0' : '5 8'}"/>
  <text x="${plotX - 16}" y="${(y + 6).toFixed(1)}" text-anchor="end" fill="#8A8794" font-family="ui-monospace,SFMono-Regular,Menlo,Consolas,monospace" font-size="16">${value.toLocaleString('en-US')}</text>`;
  }).join('\n  ');
  const description = latest
    ? `Daily npm package downloads from ${first.day} through ${latest.day}. The latest seven completed days have ${weeklyValue} downloads, and the displayed range has ${total.toLocaleString('en-US')} downloads.`
    : 'No completed daily npm package-download data is available yet.';

  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}" width="${width}" height="${height}" role="img" aria-labelledby="title desc">
  <title id="title">Weekly npm download total and daily trend for @ghostlygawd/codeweb</title>
  <desc id="desc">${xml(description)}</desc>
  <metadata>Generated by scripts/render-acquisition.mjs from npm's public downloads range API. Captured ${xml(capturedAt)}. Data period: ${xml(first?.day || 'not available')} to ${xml(latest?.day || 'not available')}. Aggregate package-download counts only; no user-level data.</metadata>
  <rect width="${width}" height="${height}" fill="#060608"/>
  <rect x="1" y="1" width="${width - 2}" height="${height - 2}" fill="none" stroke="#26242C"/>
  <text x="52" y="50" fill="#8A8794" font-family="ui-monospace,SFMono-Regular,Menlo,Consolas,monospace" font-size="17" font-weight="700" letter-spacing="3">PUBLIC NPM SIGNAL</text>
  <text x="52" y="102" fill="#E8E7EE" font-family="ui-monospace,SFMono-Regular,Menlo,Consolas,monospace" font-size="42" font-weight="800">weekly downloads</text>
  <text x="52" y="138" fill="#8A8794" font-family="ui-monospace,SFMono-Regular,Menlo,Consolas,monospace" font-size="20">@ghostlygawd/codeweb · daily trend</text>
  <text x="${width - 52}" y="92" text-anchor="end" fill="#C6F24E" font-family="ui-monospace,SFMono-Regular,Menlo,Consolas,monospace" font-size="58" font-weight="800">${xml(weeklyValue)}</text>
  <text x="${width - 52}" y="128" text-anchor="end" fill="#8A8794" font-family="ui-monospace,SFMono-Regular,Menlo,Consolas,monospace" font-size="17">${xml(weeklyLabel)}</text>
  ${grid}
  ${areaPath ? `<path d="${areaPath}" fill="#C6F24E" fill-opacity="0.10"/>` : ''}
  ${pointList ? `<polyline points="${pointList}" fill="none" stroke="#C6F24E" stroke-width="7" stroke-linejoin="bevel" stroke-linecap="square"/>` : `<text x="${plotX + (plotWidth / 2)}" y="${plotY + (plotHeight / 2)}" text-anchor="middle" fill="#8A8794" font-family="ui-monospace,SFMono-Regular,Menlo,Consolas,monospace" font-size="22">Waiting for completed daily data</text>`}
  ${markers}
  ${first ? `<text x="${plotX}" y="${plotBottom + 34}" fill="#8A8794" font-family="ui-monospace,SFMono-Regular,Menlo,Consolas,monospace" font-size="18">${xml(first.day)}</text>` : ''}
  ${latest ? `<text x="${plotX + plotWidth}" y="${plotBottom + 34}" text-anchor="end" fill="#E8E7EE" font-family="ui-monospace,SFMono-Regular,Menlo,Consolas,monospace" font-size="18" font-weight="700">${xml(latest.day)}</text>` : ''}
  <text x="52" y="552" fill="#E8E7EE" font-family="ui-monospace,SFMono-Regular,Menlo,Consolas,monospace" font-size="22" font-weight="700">${total.toLocaleString('en-US')} downloads across ${safeRows.length} completed ${safeRows.length === 1 ? 'day' : 'days'} shown</text>
  <text x="52" y="582" fill="#8A8794" font-family="ui-monospace,SFMono-Regular,Menlo,Consolas,monospace" font-size="16">through ${xml(latest?.day || '—')} · public npm API · package retrievals, not users · refreshed weekly</text>
</svg>
`;
}

export function writeAcquisitionSvg(input, output = DEFAULT_OUTPUT) {
  if (!input) throw new Error('usage: node scripts/render-acquisition.mjs <npm-range.json> [output.svg]');
  const rows = parseNpmDownloadsRange(readFileSync(resolve(input), 'utf8'));
  if (!rows.length) throw new Error('npm range input contains no valid daily downloads');
  const svg = renderAcquisitionSvg(rows);
  mkdirSync(dirname(resolve(output)), { recursive: true });
  writeFileSync(resolve(output), svg);
  return { output: resolve(output), days: rows.length };
}

// ---- The weekly ledger row (PRD-02, PRD-22) ---------------------------------------------------

// The project's own names, current and pre-transfer. Search results from these are never external.
const SELF_REPOS = ['codeweb-hq/codeweb', 'GhostlyGawd/codeweb'];
// Paths where a reference to the package means someone configured it, rather than a directory
// scraper or a README mentioning it: MCP client configs, Claude and Codex settings, a package
// manifest, or a CI workflow.
const CONFIG_PATH = /(^|\/)(\.?mcp\.json|claude_desktop_config\.json|package\.json)$|(^|\/)\.claude\/settings(\.local)?\.json$|(^|\/)\.codex\/config\.toml$|(^|\/)\.github\/workflows\/[^/]+\.ya?ml$/;
const STAFF_ASSOCIATIONS = new Set(['OWNER', 'MEMBER', 'COLLABORATOR']);
const NOT_A_REPORT_LABELS = new Set(['spam', 'invalid']);
// The fields the market kill criteria and their sensors depend on. Two null weeks in a row fail
// the ledger job: an unknown that stays unknown hides the only adoption signal the charter has.
export const DEMAND_FIELDS = ['gateReposExternal', 'externalConfigRefs', 'externalIssueAuthors'];

const answered = (search) => search != null && Number.isFinite(search.total_count);

function externalRepoSet(search, { repository, pathFilter = null }) {
  if (!answered(search)) return null;
  const self = new Set([repository, ...SELF_REPOS].filter(Boolean).map((r) => r.toLowerCase()));
  const repos = new Set();
  for (const item of Array.isArray(search.items) ? search.items : []) {
    const name = item?.repository?.full_name;
    if (typeof name !== 'string' || self.has(name.toLowerCase())) continue;
    if (item.repository.fork === true) continue; // a fork inherits config; it is not a new adopter
    if (pathFilter && !pathFilter.test(String(item.path || ''))) continue;
    repos.add(name.toLowerCase());
  }
  return repos;
}

// True when the registry shows a version published inside the npm reporting window: those weeks
// are dominated by mirrors and scanners pulling the new version, so they are not read as demand.
function releaseInWindow(registry, start, end) {
  const time = registry?.time;
  if (!time || typeof time !== 'object' || !ISO_DAY.test(start) || !ISO_DAY.test(end)) return null;
  return Object.entries(time).some(([version, at]) => version !== 'created' && version !== 'modified'
    && typeof at === 'string' && at.slice(0, 10) >= start && at.slice(0, 10) <= end);
}

function countExternalIssueAuthors(search, maintainers) {
  if (!answered(search)) return null;
  const staff = new Set(maintainers.map((m) => m.toLowerCase()));
  const authors = new Set();
  for (const issue of Array.isArray(search.items) ? search.items : []) {
    const login = issue?.user?.login;
    if (typeof login !== 'string' || staff.has(login.toLowerCase())) continue;
    if (issue.user.type === 'Bot' || login.endsWith('[bot]')) continue;
    if (STAFF_ASSOCIATIONS.has(issue.author_association)) continue;
    // Conservative on purpose: an issue closed as not planned, or labelled spam/invalid, does not
    // count. A kill criterion that undercounts trips early; one that overcounts never trips.
    if (issue.state_reason === 'not_planned') continue;
    if ((issue.labels || []).some((l) => NOT_A_REPORT_LABELS.has(String(l?.name).toLowerCase()))) continue;
    authors.add(login.toLowerCase());
  }
  return authors.size;
}

// Searches return one page of 100. The counts are exact below that and a lower bound above it,
// which is the safe direction for thresholds of 25 and 5.
export function buildLedgerRow({
  at = new Date().toISOString().slice(0, 10),
  repository,
  maintainers = [],
  npm = {},
  repo = {},
  registry = null,
  gateSearch = null,
  configSearch = null,
  issueSearch = null,
  openIssueSearch = null,
} = {}) {
  const downloads = Number.isFinite(npm?.downloads) ? npm.downloads : null;
  const periodStart = npm?.start ?? null;
  const periodEnd = npm?.end ?? null;
  const releaseWeek = downloads == null ? null : releaseInWindow(registry, periodStart, periodEnd);
  const gateRepos = externalRepoSet(gateSearch, { repository });
  const configRepos = externalRepoSet(configSearch, { repository, pathFilter: CONFIG_PATH });
  return {
    at,
    npmWeeklyDownloads: downloads,
    npmPeriodStart: periodStart,
    npmPeriodEnd: periodEnd,
    npmReleaseWeek: releaseWeek,
    npmNonReleaseWeek: releaseWeek === false ? downloads : null,
    stars: repo?.stargazers_count ?? null,
    forks: repo?.forks_count ?? null,
    // repo.open_issues_count counts pull requests too; only an issues-only search is used.
    openIssues: answered(openIssueSearch) ? openIssueSearch.total_count : null,
    gateReposExternal: gateRepos ? gateRepos.size : null,
    externalConfigRefs: gateRepos && configRepos ? new Set([...gateRepos, ...configRepos]).size : null,
    externalIssueAuthors: countExternalIssueAuthors(issueSearch, maintainers),
  };
}

export function readLedgerRows(text) {
  const rows = [];
  for (const line of String(text).split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      const row = JSON.parse(line);
      if (ISO_DAY.test(row?.at)) rows.push(row);
    } catch {
      // A torn workflow write must not hide the rows around it.
    }
  }
  return rows.sort((a, b) => a.at.localeCompare(b.at));
}

// The demand fields recorded as null in each of the last `weeks` rows. A row written before a
// field existed lacks the key entirely and is not an unmeasured week of it.
export function unmeasuredStreak(rows, { fields = DEMAND_FIELDS, weeks = 2 } = {}) {
  const recent = rows.slice(-weeks);
  if (recent.length < weeks) return [];
  return fields.filter((field) => recent.every((row) => field in row && row[field] == null));
}

// ---- CHARTER "Market kill criteria" (R1, PRD-11) -----------------------------------------------

export function readKillCriteria(charterText) {
  const text = String(charterText);
  const start = text.indexOf('## Market kill criteria');
  if (start === -1) return null;
  const next = text.indexOf('\n## ', start + 1);
  const body = text.slice(start, next === -1 ? text.length : next);
  const deadline = /\*\*Deadline: (\d{4}-\d{2}-\d{2})\.\*\*/.exec(body)?.[1];
  const repos = /At least (\d+) external repos with the gate or MCP configured/.exec(body)?.[1];
  const authors = /At least (\d+) external issue authors/.exec(body)?.[1];
  if (!deadline || !repos || !authors) return null;
  return { deadline, externalRepos: Number(repos), externalIssueAuthors: Number(authors) };
}

const latestMeasured = (rows, field) => {
  for (let i = rows.length - 1; i >= 0; i -= 1) {
    if (Number.isFinite(rows[i][field])) return { value: rows[i][field], at: rows[i].at };
  }
  return null;
};

export function killCriteriaProgress(rows, criteria, { today = new Date().toISOString().slice(0, 10), recent = 8 } = {}) {
  const goals = [
    { label: 'external repos configured', field: 'externalConfigRefs', target: criteria.externalRepos },
    { label: 'external issue authors', field: 'externalIssueAuthors', target: criteria.externalIssueAuthors },
  ].map((goal) => {
    const latest = latestMeasured(rows, goal.field);
    return { ...goal, latest, met: latest != null && latest.value >= goal.target };
  });
  const daysLeft = Math.round((Date.parse(criteria.deadline) - Date.parse(today)) / DAY_MS);
  const allMet = goals.every((g) => g.met);
  const status = allMet ? 'met' : daysLeft < 0 ? 'tripped' : 'running';
  const lines = [
    `Market kill criteria (CHARTER.md) · deadline ${criteria.deadline} · ${daysLeft >= 0 ? `${daysLeft} days left` : `passed ${-daysLeft} days ago`}`,
    ...goals.map((g) => `  ${g.met ? 'met ' : 'open'}  ${g.label}: ${g.latest ? `${g.latest.value} / ${g.target} (as of ${g.latest.at})` : `not measured / ${g.target}`}`),
    `  status: ${status === 'met' ? 'both thresholds met' : status === 'tripped' ? 'UNMET at the deadline: stop feature work and run the pivot review' : 'running'}`,
    '',
    `Last ${Math.min(recent, rows.length)} ledger rows (npm non-release-week downloads are the demand read; release weeks are mirror spikes):`,
    '  at          npm/wk  non-release  configured  issue authors  gate repos',
    ...rows.slice(-recent).map((r) => {
      const cell = (v, w) => String(v ?? '—').padStart(w);
      const npm = r.npmReleaseWeek === true ? `${r.npmWeeklyDownloads} (release week)` : '';
      return `  ${r.at}  ${cell(r.npmWeeklyDownloads, 6)}  ${cell(r.npmNonReleaseWeek, 11)}  ${cell(r.externalConfigRefs, 10)}  ${cell(r.externalIssueAuthors, 13)}  ${cell(r.gateReposExternal, 10)}${npm ? `  ${npm}` : ''}`;
    }),
  ];
  return { status, daysLeft, goals, text: lines.join('\n') };
}

// ---- Fetching the public payloads (PRD-22) ------------------------------------------------------
// Measured 2026-08-18 (run 32143218144): a refused search used to be a silent null. Since then,
// runs 43888621677 and 45226455033 recorded nulls from HTTP 429: four searches sent back to back
// on one token hit the search rate limit. So a rate-limited request is retried with backoff, the
// searches are spaced apart, and every failure names its cause.

const DEFAULT_RATE_WAIT_MS = 60_000;
const MAX_RATE_WAIT_MS = 120_000;
export const SEARCH_SPACING_MS = 10_000;
const sleepFor = (ms) => new Promise((done) => { setTimeout(done, ms); });
const printWarning = (line) => process.stdout.write(`${line}\n`);

// GitHub's secondary rate limit can answer 403 with no Retry-After and remaining > 0, naming the
// limit only in the body, so a 403 body is read and matched as well.
async function rateLimited(res) {
  if (res.status === 429) return true;
  if (res.status !== 403) return false;
  if (res.headers.get('retry-after') != null || res.headers.get('x-ratelimit-remaining') === '0') return true;
  try { return /rate limit/i.test(await res.text()); } catch { return false; }
}

function rateLimitWait(res, now = Date.now()) {
  const retryAfter = res.headers.get('retry-after');
  if (retryAfter != null && Number.isFinite(Number(retryAfter))) {
    return Math.min(Math.max(0, Number(retryAfter)) * 1000, MAX_RATE_WAIT_MS);
  }
  const reset = Number(res.headers.get('x-ratelimit-reset'));
  if (res.headers.get('x-ratelimit-remaining') === '0' && Number.isFinite(reset) && reset > 0) {
    return Math.min(Math.max(1000, (reset * 1000) - now), MAX_RATE_WAIT_MS);
  }
  return DEFAULT_RATE_WAIT_MS;
}

// GET a JSON document. Returns { status, body }; body is null when the request never answered 200
// with JSON, and the caller records that as null (not measured), never as zero.
export async function fetchJson(url, {
  headers = {},
  label = url,
  attempts = 3,
  fetchImpl = fetch,
  sleep = sleepFor,
  warn = printWarning,
  timeoutMs = 30_000,
} = {}) {
  const unmeasured = '— recorded as null (not measured, NOT zero)';
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    let res;
    try {
      res = await fetchImpl(url, { headers, signal: AbortSignal.timeout(timeoutMs) });
    } catch (err) {
      warn(`::warning::${label} unavailable (network error: ${err?.message || err}) ${unmeasured}.`);
      return { status: 0, body: null };
    }
    if (res.status === 200) {
      try {
        return { status: 200, body: JSON.parse(await res.text()) };
      } catch {
        warn(`::warning::${label} answered HTTP 200 with a body that is not JSON ${unmeasured}.`);
        return { status: 200, body: null };
      }
    }
    if (await rateLimited(res)) {
      if (attempt < attempts) {
        await sleep(rateLimitWait(res));
        continue;
      }
      warn(`::warning::${label} rate limited (HTTP ${res.status}) after ${attempts} attempts ${unmeasured}. Two null weeks in a row fail this job.`);
      return { status: res.status, body: null };
    }
    if ([401, 403, 422].includes(res.status)) {
      warn(`::warning::${label} refused (HTTP ${res.status}) ${unmeasured}. If code search keeps refusing the built-in token, set the CODE_SEARCH_TOKEN secret (a fine-grained PAT, no permissions required). See OPERATOR-ACTIONS.md §8.`);
    } else {
      warn(`::warning::${label} unavailable (HTTP ${res.status}) ${unmeasured}.`);
    }
    return { status: res.status, body: null };
  }
  return { status: 0, body: null };
}

const githubHeaders = (token) => ({
  Accept: 'application/vnd.github+json',
  'User-Agent': 'codeweb-acquisition-ledger',
  ...(token ? { Authorization: `Bearer ${token}` } : {}),
});
const searchQuery = (q) => encodeURIComponent(q);

// Every public payload the ledger row needs. npm endpoints get no credential. The four searches
// are spaced SEARCH_SPACING_MS apart so they stay under GitHub's per-minute search limits.
export async function fetchLedgerSources({
  repository,
  searchToken = '',
  defaultToken = '',
  fetchImpl = fetch,
  sleep = sleepFor,
  warn = printWarning,
  spacingMs = SEARCH_SPACING_MS,
} = {}) {
  const get = (url, label, token) => fetchJson(url, {
    label, fetchImpl, sleep, warn, headers: token === undefined ? {} : githubHeaders(token),
  }).then((r) => r.body);
  const notSelf = [...new Set([repository, ...SELF_REPOS])].map((r) => `-repo:${r}`).join(' ');
  const api = 'https://api.github.com';
  const out = {
    npm: await get('https://api.npmjs.org/downloads/point/last-week/@ghostlygawd/codeweb', 'npm weekly downloads'),
    registry: await get('https://registry.npmjs.org/@ghostlygawd%2Fcodeweb', 'npm registry document'),
    repo: await get(`${api}/repos/${repository}`, 'repo counters', defaultToken),
  };
  const searches = [
    ['openIssueSearch', `${api}/search/issues?q=${searchQuery(`repo:${repository} type:issue state:open`)}&per_page=1`, 'open issue search', defaultToken],
    ['issueSearch', `${api}/search/issues?q=${searchQuery(`repo:${repository} type:issue`)}&per_page=100`, 'issue author search', defaultToken],
    ['gateSearch', `${api}/search/code?q=${searchQuery(`"codeweb-gate" path:.github/workflows ${notSelf}`)}&per_page=100`, 'gate adoption search', searchToken],
    ['configSearch', `${api}/search/code?q=${searchQuery(`"@ghostlygawd/codeweb" ${notSelf}`)}&per_page=100`, 'config reference search', searchToken],
  ];
  for (const [index, [key, url, label, token]] of searches.entries()) {
    if (index > 0) await sleep(spacingMs);
    out[key] = await get(url, label, token);
  }
  return out;
}

// ---- CLI ---------------------------------------------------------------------------------------

function readJson(file) {
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

function flag(args, name, fallback = undefined) {
  const i = args.indexOf(`--${name}`);
  return i === -1 ? fallback : args[i + 1];
}

const maintainersFromEnv = () => String(process.env.LEDGER_MAINTAINERS || '')
  .split(',').map((m) => m.trim()).filter(Boolean);

async function snapshot(args) {
  const repository = flag(args, 'repo');
  if (!repository) throw new Error('usage: render-acquisition.mjs snapshot --repo <owner/name> [--ledger <file>]');
  const ledger = resolve(flag(args, 'ledger', DEFAULT_LEDGER));
  const defaultToken = process.env.DEFAULT_TOKEN || process.env.GITHUB_TOKEN || '';
  const sources = await fetchLedgerSources({
    repository,
    defaultToken,
    searchToken: process.env.CODE_SEARCH_TOKEN || defaultToken,
  });
  const row = buildLedgerRow({ repository, maintainers: maintainersFromEnv(), ...sources });
  appendFileSync(ledger, `${JSON.stringify(row)}\n`);
  return row;
}

function appendRow(args) {
  const dir = flag(args, 'dir');
  const repository = flag(args, 'repo');
  if (!dir || !repository) throw new Error('usage: render-acquisition.mjs row --dir <dir> --repo <owner/name> [--ledger <file>]');
  const ledger = resolve(flag(args, 'ledger', DEFAULT_LEDGER));
  const input = (name) => readJson(join(dir, `${name}.json`));
  const row = buildLedgerRow({
    repository,
    maintainers: maintainersFromEnv(),
    npm: input('npm') || {},
    repo: input('repo') || {},
    registry: input('registry'),
    gateSearch: input('gate'),
    configSearch: input('config'),
    issueSearch: input('issues'),
    openIssueSearch: input('open-issues'),
  });
  appendFileSync(ledger, `${JSON.stringify(row)}\n`);
  return row;
}

async function cli(argv) {
  const [command, ...args] = argv;
  if (command === 'snapshot') {
    process.stdout.write(`appended: ${JSON.stringify(await snapshot(args))}\n`);
    return 0;
  }
  if (command === 'row') {
    process.stdout.write(`appended: ${JSON.stringify(appendRow(args))}\n`);
    return 0;
  }
  if (command === 'check-measured') {
    const stale = unmeasuredStreak(readLedgerRows(readFileSync(resolve(args[0] || DEFAULT_LEDGER), 'utf8')));
    if (!stale.length) return 0;
    process.stdout.write(`::error::${stale.join(', ')} recorded as null two weeks running. These feed the CHARTER market kill criteria; set the CODE_SEARCH_TOKEN secret (OPERATOR-ACTIONS.md §8) or fix the failing search.\n`);
    return 1;
  }
  if (command === 'progress') {
    const rows = readLedgerRows(readFileSync(resolve(args[0] || DEFAULT_LEDGER), 'utf8'));
    const criteria = readKillCriteria(readFileSync(resolve(args[1] || DEFAULT_CHARTER), 'utf8'));
    if (!criteria) throw new Error('CHARTER.md has no parseable "Market kill criteria" section');
    const report = killCriteriaProgress(rows, criteria);
    process.stdout.write(`${report.text}\n`);
    if (report.status === 'tripped') {
      process.stdout.write(`::error::Market kill criteria unmet at ${criteria.deadline}. Feature work stops; run the pivot review (CHARTER.md).\n`);
      return 1;
    }
    return 0;
  }
  const result = writeAcquisitionSvg(command, args[0]);
  process.stdout.write(`render-acquisition: wrote ${result.output} from ${result.days} completed day(s)\n`);
  return 0;
}

if (process.argv[1] && sameFile(process.argv[1], fileURLToPath(import.meta.url))) {
  process.exitCode = await cli(process.argv.slice(2));
}
