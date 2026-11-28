// T8.1 (UX-05, QA-26, UX-19): claim rules that apply to every surface a stranger can read.
//
// The barred-claims list started in tests/launch-drafts.test.mjs, where it guarded two launch
// drafts and nothing else, while README, the site, product.json and the proof strip carried the
// same claims (QA-03/04). It lives here now, so check-consistency applies it to every public
// surface and the drafts test imports the same list. Pure functions over a repo root, so tests
// can pin them on fixture trees.

import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const read = (root, rel) => readFileSync(join(root, rel), 'utf8');
const readJson = (root, rel) => { try { return JSON.parse(read(root, rel)); } catch { return null; } };

/**
 * Claims no public surface may state. Each entry names the ruling that barred it.
 * R4 (CHARTER, 2026-11-28): unreproducible numbers are withdrawn until re-measured.
 */
export const BARRED_CLAIMS = [
  // T8.5: paraphrases count ("126-fold", "126:1", "no disagreements"). The 490k rule looks behind
  // for a digit, comma or point so a larger number ("1,492,000") is not read as the receipt.
  { id: 'ratio-126', ruling: 'R4', re: /\b126\s*(?:[x×]|times\b|-?\s*fold\b|:\s*1\b)|\bfactor of 126\b/i,
    why: 'the 126x context ratio is withdrawn until re-measured (oracle-ab.json input graph is not reproducible)' },
  { id: 'oracle-490k', ruling: 'R4', re: /(?<![\d,.])\b49\d(?:[,.  ]?\d{3}\b|\s*k\b)/i,
    why: 'the ~490k-comparisons receipt is withdrawn until re-measured (correctness-query.json fails at HEAD)' },
  { id: 'oracle-zero', ruling: 'R4', re: /\b(?:0|zero|no)\s+disagreements?\b|\bdisagreed\s+0\s+times\b/i,
    why: 'the "0 disagreements" oracle receipt is withdrawn until re-measured (correctness-query.json fails at HEAD)' },
  { ruling: 'C7', re: /\bsponsor\w*\b[^\n]{0,80}\b(?:pays?|paying|paid|funds?|funding|funded|bills?)\b/i,
    why: 'the sponsorship cost premise was ruled fabricated' },
  { ruling: 'C7', re: /\b(?:pays?|paying|paid|funds?|funding|funded|bills?)\b[^\n]{0,80}\bsponsor\w*\b/i,
    why: 'the sponsorship cost premise was ruled fabricated' },
  { ruling: 'C3', re: /\btwo modes\b/i,
    why: '"two modes" external-review billing was demoted to a feature note' },
  { ruling: 'C4', re: /\$\s*\d|\bSLA\b/i,
    why: 'enterprise price and SLA language was dropped' },
  { ruling: 'dontClaim', re: /\bfinds all clones\b|\b100%\s*recall\b/i,
    why: 'body-confirmed overlap only' },
  { ruling: 'dontClaim', re: /\breplaces human review\b/i,
    why: 'a structural pre-flight, not a semantic verdict' },
  { ruling: 'dontClaim', re: /\bprovably edit better\b/i,
    why: 'H18 was a null' },
  // T8.5 copy corrections. Each names the finding that removed the claim.
  { id: 'parse-free', ruling: 'UX-20', re: /\bparse-free\b/i,
    why: 'the extractor is a regex fast path plus optional tree-sitter parsers, default-on when installed' },
  { id: 'break-less', ruling: 'UX-25', re: /\bbreaks? less\b/i,
    why: 'CHARTER, The job: the edit-quality experiment did not measure an improvement' },
  { id: 'hosted-cost', ruling: 'UX-26', re: /\bcosts? us nothing\b|\bfor us or for you\b/i,
    why: 'no operator ruling on hosted per-run cost; CHARTER invariant: economic premises trace to the operator' },
  { id: 'cost-equal', ruling: 'UX-36', re: /\b(?:equal|same)\s+(?:total\s+)?(?:token\s+|context\s+)?(?:cost|spend)\b/i,
    why: 'the token delta was within noise: use "similar total token cost" (CHARTER, Problem)' },
  { id: 'scaling-extrapolation', ruling: 'CLI-18', re: /\btimes as long to map\b|\btwice as many symbols\b/i,
    why: 'the scaling fit is warm and startup-dominated (100 to 3,215 symbols); cold time tracks file count' },
  { id: 'never-writes-source', ruling: 'MCP-15', re: /\bcodeweb never writes source\b/i,
    why: '`codemod --write` writes source from the CLI; say which command is read-only' },
];

/** Text as a reader sees it: tags, entities and Markdown emphasis removed, whitespace collapsed. */
export function readerText(s) {
  return String(s)
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&gt;/g, '>').replace(/&lt;/g, '<').replace(/&quot;/g, '"').replace(/&amp;/g, '&').replace(/&nbsp;/g, ' ')
    .replace(/\*\*|__|[*`]/g, '')
    .replace(/\s+/g, ' ');
}

function stringsOf(v, out = [], skipKey = null) {
  if (typeof v === 'string') out.push(v);
  else if (Array.isArray(v)) v.forEach((x) => stringsOf(x, out, skipKey));
  else if (v && typeof v === 'object') {
    for (const [k, x] of Object.entries(v)) if (k !== skipKey) stringsOf(x, out, skipKey);
  }
  return out;
}

// Hand-written public surfaces. Built output is read too (docs/*.html, docs/llms.txt): the source
// can be clean while the committed page readers load is a stale snapshot.
// The set is the one CLAUDE.md's drift audit names (README, site copy, npm and plugin
// descriptions, docs/ROADMAP.md), plus the image README embeds, the gate guide and the stdout copy.
const FIXED_SURFACES = [
  'README.md',
  'site/build.mjs',
  'assets/brand/proof-strip.svg',
  'docs/ROADMAP.md',
  'docs/ci-gate.md',
  'docs/llms.txt',
  'scripts/lib/product-copy.mjs',
  '.claude-plugin/marketplace.json',
  // T8.5 (MCP-15, PLG-22): Pages serves docs/*.md raw, so the current reference docs are public
  // copy too; the hook README is the plugin's description of what it injects.
  'docs/README.md',
  'docs/reference.md',
  'docs/cli.md',
  'docs/agent-tools-v2.md',
  'docs/graphify-comparison.md',
  'hooks/README.md',
];
// Manifests whose public text is the description field.
const DESCRIPTION_SURFACES = ['package.json', '.claude-plugin/plugin.json', '.codex-plugin/plugin.json', 'server.json'];
// Pages that are dated records, not current claims: the changelog renders CHANGELOG.md, and the
// case study is a dated July 2026 record of an older axios run.
const RECORD_PAGES = new Set(['changelog.html', 'case-study.html']);
const isRecord = (rel) => RECORD_PAGES.has(rel.slice(rel.lastIndexOf('/') + 1));

// Code surfaces: comment lines are not public, and "$1" in a replacement string is a regex
// backreference, not a price.
const SHELL_POSITIONAL = /\$[1-9](?![\d.,])/g;
const codeText = (s) => s.split('\n').filter((l) => !/^\s*(?:\/\/|\/?\*)/.test(l)).join('\n')
  .replace(SHELL_POSITIONAL, ' ');
// T8.5: in Markdown, "$1" inside a fenced block or an inline code span is a shell positional, not a
// price. Prose keeps every "$", so a real price outside code still fails C4.
const markdownText = (s) => s.replace(/```[\s\S]*?```|`[^`\n]+`/g, (code) => code.replace(SHELL_POSITIONAL, ' '));

const htmlIn = (root, dir) => (existsSync(join(root, dir))
  ? readdirSync(join(root, dir)).filter((f) => f.endsWith('.html')).sort().map((f) => `${dir}/${f}`)
  : []);

/** Every public claim surface present under root, as [label, readerText]. */
export function claimSurfaces(root) {
  const product = readJson(root, 'site/data/product.json');
  // The honesty ledger quotes what we refuse to claim. Quoting the refusal is not the claim.
  const refusals = (product?.dontClaim || []).map((d) => d.instead_of).filter(Boolean);
  const unquote = (s) => refusals.reduce((t, r) => t.split(r).join(' '), s);
  const out = [];
  const add = (rel, text) => out.push([rel, readerText(unquote(text))]);
  for (const rel of [
    ...FIXED_SURFACES,
    ...htmlIn(root, 'site/content'),
    ...htmlIn(root, 'site/templates'),
    ...htmlIn(root, 'docs'),
  ]) {
    if (isRecord(rel) || !existsSync(join(root, rel))) continue;
    const text = read(root, rel);
    add(rel, rel.endsWith('.mjs') ? codeText(text) : rel.endsWith('.md') ? markdownText(text) : text);
  }
  for (const rel of DESCRIPTION_SURFACES) {
    const j = readJson(root, rel);
    if (j && typeof j.description === 'string') add(`${rel} (description)`, j.description);
  }
  if (product) add('site/data/product.json', stringsOf(product, [], 'instead_of').join('\n'));
  return out;
}

/** Barred claims on any public surface. */
export function auditBarredClaims(root) {
  const problems = [];
  for (const [rel, text] of claimSurfaces(root)) {
    for (const b of BARRED_CLAIMS) {
      const m = b.re.exec(text);
      if (m) problems.push(`${rel} states "${m[0].trim()}" — ${b.ruling}: ${b.why}`);
    }
  }
  return problems;
}

/**
 * CHARTER R4: the caller-recall pair stays only with the framing "v0.9.0 pilot, N tasks". The
 * pair, version and task count all come from the pilot receipt, so a re-run moves the rule with
 * it. Skipped when the receipt is absent (fixture repos).
 */
export function auditPilotFraming(root) {
  const pilot = readJson(root, 'bench/experiments/efficiency-pilot.reps5-v090.json');
  if (!pilot) return [];
  const c = Math.round((pilot.means?.control?.recall ?? NaN) * 100);
  const t = Math.round((pilot.means?.treatment?.recall ?? NaN) * 100);
  const version = pilot.engine?.version;
  const tasks = Array.isArray(pilot.perTaskAgg) ? pilot.perTaskAgg.length : null;
  if (!Number.isFinite(c) || !Number.isFinite(t) || !version || !tasks) return [];
  const pct = (n) => `\\b${n}\\s*(?:%|percent)`;
  const dec = (n) => `\\b0\\.${String(n).padStart(2, '0')}\\b`;
  const pairs = [
    new RegExp(`${pct(c)}[\\s\\S]{0,160}?${pct(t)}|${pct(t)}[\\s\\S]{0,160}?${pct(c)}`, 'gi'),
    new RegExp(`${dec(c)}\\s*(?:→|->|to)\\s*${dec(t)}`, 'g'),
  ];
  const versionRe = new RegExp(`\\bv?${version.replace(/\./g, '\\.')}\\b`);
  const tasksRe = /\b(\d+|one|two|three|four|five|six|seven|eight|nine|ten)[- ]tasks?\b/gi;
  const WORDS = { one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10 };
  const problems = [];
  for (const [rel, text] of claimSurfaces(root)) {
    for (const re of pairs) {
      for (const m of text.matchAll(re)) {
        const near = text.slice(Math.max(0, m.index - 400), m.index + m[0].length + 400);
        const stated = [...near.matchAll(tasksRe)].map((x) => WORDS[x[1].toLowerCase()] ?? Number(x[1]));
        if (!versionRe.test(near) || !stated.includes(tasks)) {
          problems.push(`${rel} states the recall pair "${m[0].slice(0, 40)}" without the framing "v${version} pilot, ${tasks} tasks" nearby — CHARTER R4`);
        }
      }
    }
  }
  return problems;
}

/**
 * UX-19: every symbol or domain count stated about the demo equals docs/demo/axios.graph.json.
 * A count is "about the demo" when "axios" or "demo" sits just before or after it. The case
 * study is a dated record of an older axios run and is excluded by claimSurfaces.
 */
// T8.5: counts written as words ("eight domains", "one digest") are claims too.
const WORDS = { zero: 0, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9,
  ten: 10, eleven: 11, twelve: 12, thirteen: 13, fourteen: 14, fifteen: 15, sixteen: 16, seventeen: 17,
  eighteen: 18, nineteen: 19, twenty: 20, thirty: 30, forty: 40, fifty: 50 };
const NUM = `\\d[\\d,]*|${Object.keys(WORDS).join('|')}`;
const countOf = (s) => (Object.hasOwn(WORDS, s.toLowerCase()) ? WORDS[s.toLowerCase()] : Number(s.replace(/,/g, '')));
const COUNT_DOMAINS = new RegExp(`\\b(${NUM})\\s+domains\\b`, 'gi');

export function auditDemoCounts(root) {
  const graph = readJson(root, 'docs/demo/axios.graph.json');
  if (!graph || !Array.isArray(graph.nodes)) return [];
  const symbols = graph.nodes.length;
  const domains = new Set(graph.nodes.map((n) => n.domain)).size;
  const surfaces = claimSurfaces(root);
  // The demo page's own head block is written by site/build.mjs; the rest of that file is the
  // generated report, whose embedded graph data is not prose.
  const demo = existsSync(join(root, 'docs/demo/index.html')) ? read(root, 'docs/demo/index.html') : '';
  const head = /<!--cw-head-->[\s\S]*?<!--\/cw-head-->/.exec(demo);
  if (head) {
    const said = [...head[0].matchAll(/<title>([^<]*)<\/title>|content="([^"]*)"/g)].map((m) => m[1] ?? m[2]);
    surfaces.push(['docs/demo/index.html (head)', readerText(said.join('\n'))]);
  }
  const problems = [];
  const about = (text, i, len) => /axios|demo/i.test(text.slice(Math.max(0, i - 120), i + len + 60));
  for (const [rel, text] of surfaces) {
    for (const m of text.matchAll(/\b(\d[\d,]*)\s+(?:product\s+)?symbols\b/gi)) {
      const n = Number(m[1].replace(/,/g, ''));
      if (n !== symbols && about(text, m.index, m[0].length)) {
        problems.push(`${rel} says the demo has "${m[0]}" but docs/demo/axios.graph.json has ${symbols} nodes`);
      }
    }
    for (const m of text.matchAll(COUNT_DOMAINS)) {
      if (countOf(m[1]) !== domains && about(text, m.index, m[0].length)) {
        problems.push(`${rel} says the demo has "${m[0]}" but docs/demo/axios.graph.json has ${domains} domains`);
      }
    }
  }
  return problems;
}

// ---- T8.5: receipt values, speed qualifiers, the roadmap, withdrawn features ---------------

/**
 * The determinism and edit-safety numbers equal their receipts on every surface (homepage, README,
 * proof strip, product.json headline, llms.txt and the rest of claimSurfaces). A count is checked
 * when it sits near the claim it belongs to, so "20 runs" beside "digest" is the determinism R.
 * Skipped per receipt when the receipt is absent (fixture repos).
 */
// The sentence around a match, so "5 runs" in the pilot card is not read as the determinism R of
// the card beside it.
function sentenceAt(text, i, len) {
  const before = text.slice(Math.max(0, i - 200), i);
  const cut = Math.max(before.search(/[.!?]\s(?!.*[.!?]\s)/) + 1, 0);
  const after = text.slice(i + len, i + len + 200);
  const end = after.search(/[.!?](?:\s|$)/);
  return before.slice(cut) + text.slice(i, i + len) + (end < 0 ? after : after.slice(0, end));
}

export function auditReceiptValues(root) {
  const det = readJson(root, 'bench/results/determinism.json');
  const safe = readJson(root, 'bench/results/edit-safety.json');
  const H1 = det?.perHypothesis?.find((h) => h.id === 'H1')?.value;
  const H5 = safe?.perHypothesis?.find((h) => h.id === 'H5');
  const rules = [];
  if (H1 && Array.isArray(H1.perRepo)) {
    const near = /digest|determinis/i;
    rules.push(
      { re: new RegExp(`\\b(${NUM})\\s+(?:distinct\\s+|graph\\s+|structural\\s+|raw\\s+)?digests?\\b`, 'gi'),
        want: Math.max(...H1.perRepo.map((r) => r.distinctRawDigests)), near, src: 'determinism.json H1 distinctRawDigests' },
      { re: new RegExp(`\\b(${NUM})\\s+runs\\b`, 'gi'), want: H1.R, near, src: 'determinism.json H1 R' },
      { re: new RegExp(`\\b(${NUM})\\s+(?:SHA-pinned\\s+|pinned\\s+|test\\s+)?(?:corpus\\s+)?repo(?:s|sitories)\\b`, 'gi'),
        want: H1.perRepo.length, near, src: 'determinism.json H1 perRepo' },
    );
  }
  if (safe && H5) {
    const near = /edit-safety|pre-flight|violations/i;
    rules.push(
      { re: new RegExp(`\\b(${NUM})\\s+violations\\b`, 'gi'), want: H5.value, near, src: 'edit-safety.json H5 value' },
      { re: new RegExp(`\\b(${NUM})\\s+(?:edit\\s+|in-process\\s+)?(?:ops|operations|simulated edits)\\b`, 'gi'),
        want: safe.T?.H5, near, src: 'edit-safety.json T.H5' },
      { re: new RegExp(`\\b(${NUM})\\s+(?:CLI|command-line)\\s+trials\\b`, 'gi'), want: safe.T?.H5_cli, near, src: 'edit-safety.json T.H5_cli' },
    );
  }
  const problems = [];
  for (const [rel, text] of claimSurfaces(root)) {
    for (const r of rules) {
      if (r.want == null) continue;
      for (const m of text.matchAll(r.re)) {
        if (!r.near.test(sentenceAt(text, m.index, m[0].length))) continue;
        if (countOf(m[1]) !== r.want) problems.push(`${rel} says "${m[0]}" but ${r.src} records ${r.want}`);
      }
    }
  }
  return problems;
}

/**
 * UX-10, CLI-18: a "~3 s" first-map promise holds only at the size it was measured for, so it
 * always carries "3,000 symbols" (or "3k symbols") beside it.
 */
export function auditSpeedClaims(root) {
  const promise = /(?:~|≈|approximately\s+|about\s+)\s*3\s*(?:s\b|sec(?:ond)?s?\b)/gi;
  const qualifier = /\b3(?:,000|k)[- ]symbols?\b/i;
  const problems = [];
  for (const [rel, text] of claimSurfaces(root)) {
    for (const m of text.matchAll(promise)) {
      const ctx = text.slice(Math.max(0, m.index - 120), m.index + m[0].length + 120);
      if (!qualifier.test(ctx)) {
        problems.push(`${rel} promises "${m[0].trim()}" without "for 3,000 symbols" — UX-10/CLI-18: the time holds only at that size`);
      }
    }
  }
  return problems;
}

/**
 * UX-27: docs/ROADMAP.md is refreshed on or after the latest release, has one "Now", names the
 * charter's dated end of Next, and does not call a shipped version "release preparation".
 */
export function auditRoadmap(root) {
  if (!existsSync(join(root, 'docs/ROADMAP.md'))) return [];
  const roadmap = read(root, 'docs/ROADMAP.md');
  const problems = [];
  const changelog = existsSync(join(root, 'CHANGELOG.md')) ? read(root, 'CHANGELOG.md') : '';
  const releases = [...changelog.matchAll(/^## \[(\d+\.\d+\.\d+)\] - (\d{4}-\d{2}-\d{2})/gm)].map((m) => ({ v: m[1], date: m[2] }));
  const latest = releases.sort((a, b) => b.date.localeCompare(a.date))[0];
  const refreshed = /Refreshed (\d{4}-\d{2}-\d{2})/.exec(roadmap)?.[1];
  if (!refreshed) problems.push('docs/ROADMAP.md has no "Refreshed YYYY-MM-DD" date — UX-27');
  else if (latest && refreshed < latest.date) {
    problems.push(`docs/ROADMAP.md was refreshed ${refreshed}, before the latest release (${latest.v}, ${latest.date}) — UX-27: refresh it in the release drift audit`);
  }
  const nows = roadmap.match(/^## Now\b/gm) || [];
  if (nows.length > 1) problems.push(`docs/ROADMAP.md has ${nows.length} "## Now" sections (two "Now" sections) — UX-27: one current milestone`);
  const charter = existsSync(join(root, 'CHARTER.md')) ? read(root, 'CHARTER.md') : '';
  const nextEnds = /Next ends on \*\*(\d{4}-\d{2}-\d{2})\*\*/.exec(charter)?.[1];
  if (nextEnds && !roadmap.includes(nextEnds)) problems.push(`docs/ROADMAP.md does not state the charter's end date for Next (${nextEnds}) — UX-27`);
  const vNum = (v) => v.split('.').map(Number).reduce((a, x) => a * 1000 + x, 0);
  for (const m of roadmap.matchAll(/(\d+\.\d+\.\d+) release preparation/g)) {
    if (latest && vNum(m[1]) <= vNum(latest.v)) problems.push(`docs/ROADMAP.md says "${m[0]}" but ${latest.v} has shipped — UX-27`);
  }
  return problems;
}

// Features that were deleted and withdrawn (CHARTER C9). A surface may name them only as history.
const WITHDRAWN_FEATURES = [
  { re: /\bshards\.mjs\b|\bsharded subgraphs?\b|\bper-shard subgraphs?\b/gi, ruling: 'CHARTER C9',
    why: 'lib/shards.mjs was deleted on 2026-07-19 and the F10 claim withdrawn' },
];

/** MCP-15: a withdrawn feature appears on a public surface only beside the word that dates it. */
export function auditWithdrawnFeatures(root) {
  const history = /deleted|withdrawn|removed|retired|historical|no longer/i;
  const problems = [];
  for (const [rel, text] of claimSurfaces(root)) {
    for (const f of WITHDRAWN_FEATURES) {
      for (const m of text.matchAll(f.re)) {
        const ctx = text.slice(Math.max(0, m.index - 200), m.index + m[0].length + 200);
        if (!history.test(ctx)) problems.push(`${rel} describes "${m[0]}" as current — ${f.ruling}: ${f.why}`);
      }
    }
  }
  return problems;
}

// ---- T5.1 (UX-06, OPS-29, CLI-31, SEC-24, PRD-07): the org move -----------------------------
//
// The repo moved from the maintainer's personal account to codeweb-hq. Old links, install
// commands and `uses:` pins keep working only through GitHub's rename redirect, which stops the
// day a `codeweb` repo appears under the old account; then installs and Action pins resolve to
// that repo. So the old name may not appear anywhere a reader, installer or CI job can find it.
//
// Not matched, on purpose: the npm scope `@ghostlygawd/codeweb` (ADR-0004 keeps it), sponsor
// and author links (`github.com/sponsors/GhostlyGawd`, `github.com/GhostlyGawd`), and other
// repos under the account. `io.github.` is the MCP registry form of the slug.
export const OLD_ORG_RE = /(?:^|[^@\w.%-]|io\.github\.)GhostlyGawd\/codeweb(?![\w-])|ghostlygawd\.github\.io\/codeweb/i;

// Whole paths that are records or not public copy. CHANGELOG history and its archive record
// what happened under the old name; dated reports and bench receipts are records too; tests use
// the old name as fixtures; FUNDING.yml is a personal identity link. reports/submissions/README.md
// is a live listing doc, so it is read.
const OLD_ORG_SKIP_DIRS = new Set(['.git', 'node_modules', '.codeweb', '.live', 'tests', 'bench/corpus', 'bench/results', '.claude/worktrees']);
const OLD_ORG_SKIP_FILES = new Set(['CHANGELOG.md', 'docs/changelog-archive.md', 'docs/changelog.html', '.github/FUNDING.yml']);
const isOldOrgRecord = (rel) => OLD_ORG_SKIP_FILES.has(rel)
  || (rel.startsWith('reports/') && rel !== 'reports/submissions/README.md')
  || (rel.startsWith('bench/') && rel.endsWith('.json'));
const OLD_ORG_TEXT = /\.(?:md|html?|m?js|cjs|json|ya?ml|txt|svg|sh|py|toml|xml)$/;

// Lines that must name the old name to do their job, each with the reason.
const OLD_ORG_DELIBERATE = [
  { rel: 'scripts/render-acquisition.mjs', line: /^const SELF_REPOS = /,
    why: 'the adoption ledger excludes codeweb itself under both names, or old search hits count as adopters' },
  { rel: 'OPERATOR-ACTIONS.md', line: /io\.github\.GhostlyGawd\/codeweb/,
    why: 'the runbook names the old registry entries so the operator can deprecate them' },
];

function walkText(root, rel = '', out = []) {
  for (const e of readdirSync(join(root, rel), { withFileTypes: true })) {
    const r = rel ? `${rel}/${e.name}` : e.name;
    if (e.isDirectory()) { if (!OLD_ORG_SKIP_DIRS.has(r)) walkText(root, r, out); }
    else if (e.isFile() && OLD_ORG_TEXT.test(e.name) && !isOldOrgRecord(r)) out.push(r);
  }
  return out;
}

/** Every old-org string in the repo outside the records and deliberate references, as `rel:line …`. */
export function auditOldOrg(root) {
  const problems = [];
  for (const rel of walkText(root).sort()) {
    const text = read(root, rel);
    if (!OLD_ORG_RE.test(text)) continue;
    text.split('\n').forEach((line, i) => {
      const m = OLD_ORG_RE.exec(line);
      if (!m || OLD_ORG_DELIBERATE.some((d) => d.rel === rel && d.line.test(line))) return;
      problems.push(`${rel}:${i + 1} names the old repo "${m[0].replace(/^[^\w]/, '')}" — use codeweb-hq/codeweb (codeweb-hq.github.io/codeweb, io.github.codeweb-hq/codeweb); the old name works only through GitHub's rename redirect`);
    });
  }
  return problems;
}

// T5.6 (CLI-22, SEC-19): an npx recipe that launches codeweb names the version npm serves
// (site/data/published-version.json). An unpinned recipe runs npm's `latest` on every agent start,
// so one bad publish reaches every configured editor; a pin npm does not serve fails to install.
// Built pages and product.json carry `{{version}}`, filled by site/build.mjs from the same stamp;
// literal pins (README, docs/*.md, the editor lens) move with the stamp in release-steps stamp-site.
// Two shapes launch the package: a shell command (`npx`, `npm exec`, with or without -y/-p), and a
// quoted element of an args array (the JSON and TOML recipes setup prints, often pasted multi-line).
// An array element sits after `[` or `,` and before `,` or `]`, so a package name used as a JSON key
// or value (package.json name, marketplace.json, server.json) is not a recipe.
// Group `pin` is whatever follows `@` after the package name, or undefined when nothing does.
const NPX_RECIPE_RES = [
  /(?:npx|npm\s+exec)\s+(?:(?:-y|--yes)\s+)?(?:(?:-p|--package)(?:\s+|=))?@ghostlygawd\/codeweb(?![\w-])(?:@(?<pin>[^\s`'"<>)\]]*))?/g,
  /(?<=[[,]\s*)(["'])@ghostlygawd\/codeweb(?:@(?<pin>[^"'\s]*))?(?=\1\s*[,\]])/g,
];
const recipeMatches = (text) => NPX_RECIPE_RES.flatMap((re) => [...text.matchAll(re)]).sort((x, y) => x.index - y.index);
const SEMVER = /^\d+\.\d+\.\d+(?:-[\w.]+)?$/;
// Dated records keep the command they recorded: audits, specs, reviews, receipts, the changelog,
// the ADR log, and the terminal recordings under assets/screens.
const PIN_SKIP_DIRS = new Set([...OLD_ORG_SKIP_DIRS, 'bench', 'reports', 'evidence', 'docs/specs', 'docs/decisions',
  'docs/proposals', 'assets/screens']);
const PIN_SKIP_FILES = new Set([...OLD_ORG_SKIP_FILES, 'DECISIONS.md']);
const isPinRecord = (rel) => PIN_SKIP_FILES.has(rel) || /^docs\/[\w-]*review-\d{4}-\d{2}-\d{2}\.md$/.test(rel);

function walkPinSurfaces(root, rel = '', out = []) {
  for (const e of readdirSync(join(root, rel), { withFileTypes: true })) {
    const r = rel ? `${rel}/${e.name}` : e.name;
    if (e.isDirectory()) { if (!PIN_SKIP_DIRS.has(r)) walkPinSurfaces(root, r, out); }
    else if (e.isFile() && OLD_ORG_TEXT.test(e.name) && !isPinRecord(r)) out.push(r);
  }
  return out;
}

const publishedVersion = (root) => JSON.parse(read(root, 'site/data/published-version.json')).version;

/** Every npx recipe outside the records that is unpinned, floating, or pinned to another version
 *  than the one npm serves, as `rel:line …`. Skipped when the repo has no stamp (fixture trees). */
export function auditNpxPins(root) {
  if (!existsSync(join(root, 'site', 'data', 'published-version.json'))) return [];
  const want = publishedVersion(root);
  const fix = `pin @ghostlygawd/codeweb@${want}, the version npm serves (site/data/published-version.json); in site/content and product.json write @{{version}}`;
  const problems = [];
  for (const rel of walkPinSurfaces(root).sort()) {
    const text = read(root, rel);
    if (!text.includes('@ghostlygawd/codeweb')) continue;
    for (const m of recipeMatches(text)) {
      const pin = m.groups.pin;
      if (pin === want || pin === '{{version}}' || pin?.startsWith('${')) continue;
      const what = pin === undefined || pin === '' ? 'has no version, so it runs npm latest on every start'
        : SEMVER.test(pin) ? `pins ${pin}, which is not the version npm serves` : `pins the floating tag "${pin}"`;
      const line = text.slice(0, m.index).split('\n').length;
      problems.push(`${rel}:${line} npx recipe "${m[0].replace(/^["']/, '')}" ${what} — ${fix}`);
    }
  }
  return problems;
}

const repin = (text, version) => NPX_RECIPE_RES.reduce((t, re) => t.replace(re, (...a) => {
  const m = a[0], pin = a.at(-1).pin;
  return pin && SEMVER.test(pin) ? m.slice(0, m.length - pin.length) + version : m;
}), text);

/** Files carrying a literal release pin, the files stamp-site rewrites. The release workflow's site
 *  job commits a reviewed list of paths; tests/pinned-recipes.test.mjs checks it covers these. */
export function npxPinFiles(root) {
  return walkPinSurfaces(root).filter((rel) => {
    const text = read(root, rel);
    return text.includes('@ghostlygawd/codeweb@') && recipeMatches(text).some((m) => SEMVER.test(m.groups.pin || ''));
  }).sort();
}

/** release-steps stamp-site: move every literal recipe pin on the audited surfaces to `version`.
 *  Unpinned and floating recipes are left for auditNpxPins to report. Returns the changed files.
 *  Refuses, before writing anything, to touch .github/: GITHUB_TOKEN cannot push workflow changes,
 *  and a workflow pin should move in a reviewed change. */
export function writeNpxPins(root, version) {
  const edits = npxPinFiles(root).map((rel) => [rel, read(root, rel)]).map(([rel, before]) => [rel, before, repin(before, version)])
    .filter(([, before, after]) => after !== before);
  const workflows = edits.filter(([rel]) => rel.startsWith('.github/')).map(([rel]) => rel);
  if (workflows.length) throw new Error(`refusing to rewrite npx recipe pins under .github/ (${workflows.join(', ')}): the release job cannot push workflow changes; move them in a reviewed commit`);
  for (const [rel, , after] of edits) writeFileSync(join(root, rel), after);
  return edits.map(([rel]) => rel);
}

// ---- CHARTER R5: Teams is described as planned (T0.5's sweep, shared since T8.5) ------------
//
// Moved here from tests/teams-claims.test.mjs so the launch drafts get the same sentence sweep as
// the site. T8.5 adds existence claims about the hosted tier ("There is a hosted tier",
// "degrades the hosted service"): a "price intent" in the same sentence does not make the
// service exist, so those need a hedge about the service itself.

/** Present-tense verbs that describe a running service doing something for you. */
export const TEAMS_CAPABILITY = /\b(keeps|does|tracks|hosts|runs|gives|provides|stores|holds|aggregates|lets|offers|accepts|includes|delivers|shows|sends|posts|syncs|watches|now exists|is (?:live|available|open))\b/i;
/** Words that make the same sentence a statement of intent rather than a claim. */
export const TEAMS_HEDGE = /\b(planned|plans?|intended|intends|intent|will|would|in development|not yet|not a live offer|still being built)\b/i;
// An existence claim about the hosted tier, and the narrower hedge it needs ("intent" is about the
// price, not about whether the service exists).
const HOSTED_EXISTS = /\bthere (?:is|are) (?:a |an )?hosted\b|\bhosted (?:tier|service) (?:is (?:live|available|open|running)|exists)\b|\b(?:degrades|serves|bills) the hosted\b/i;
const HOSTED_HEDGE = /\b(planned|plans?|will|would|in development|not yet|not built|not installable|still being built)\b/i;

/** Readable text of a surface: markup, comments, and URLs removed, split into sentences. */
export function teamsSentences(text) {
  return text
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\]\([^)]*\)/g, ']')
    .replace(/https?:\/\/\S+/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .split(/(?<=[.!?])\s+|\n\s*\n/)
    .map((s) => s.replace(/\s+/g, ' ').trim())
    .filter(Boolean);
}

/** Sentences that describe Teams, or the hosted tier, as running today. */
export function unhedgedTeamsClaims(text) {
  return teamsSentences(text).filter((s) =>
    (/\bTeams\b/.test(s) && TEAMS_CAPABILITY.test(s) && !TEAMS_HEDGE.test(s))
    || (HOSTED_EXISTS.test(s) && !HOSTED_HEDGE.test(s)));
}
