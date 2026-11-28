// T8.1 (UX-05, QA-26, UX-19): claim rules that apply to every surface a stranger can read.
//
// The barred-claims list started in tests/launch-drafts.test.mjs, where it guarded two launch
// drafts and nothing else, while README, the site, product.json and the proof strip carried the
// same claims (QA-03/04). It lives here now, so check-consistency applies it to every public
// surface and the drafts test imports the same list. Pure functions over a repo root, so tests
// can pin them on fixture trees.

import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

const read = (root, rel) => readFileSync(join(root, rel), 'utf8');
const readJson = (root, rel) => { try { return JSON.parse(read(root, rel)); } catch { return null; } };

/**
 * Claims no public surface may state. Each entry names the ruling that barred it.
 * R4 (CHARTER, 2026-11-28): unreproducible numbers are withdrawn until re-measured.
 */
export const BARRED_CLAIMS = [
  { id: 'ratio-126', ruling: 'R4', re: /\b126\s*(?:[x×]|times\b)|\bfactor of 126\b/i,
    why: 'the 126x context ratio is withdrawn until re-measured (oracle-ab.json input graph is not reproducible)' },
  { id: 'oracle-490k', ruling: 'R4', re: /\b49\d(?:[,.  ]?\d{3}\b|\s*k\b)/i,
    why: 'the ~490k-comparisons receipt is withdrawn until re-measured (correctness-query.json fails at HEAD)' },
  { id: 'oracle-zero', ruling: 'R4', re: /\b(?:0|zero)\s+disagreements?\b|\bdisagreed\s+0\s+times\b/i,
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
];

/** Text as a reader sees it: tags, entities and Markdown emphasis removed, whitespace collapsed. */
export function readerText(s) {
  return String(s)
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&gt;/g, '>').replace(/&lt;/g, '<').replace(/&amp;/g, '&').replace(/&nbsp;/g, ' ')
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
];
// Manifests whose public text is the description field.
const DESCRIPTION_SURFACES = ['package.json', '.claude-plugin/plugin.json', '.codex-plugin/plugin.json', 'server.json'];
// Pages that are dated records, not current claims: the changelog renders CHANGELOG.md, and the
// case study is a dated July 2026 record of an older axios run.
const RECORD_PAGES = new Set(['changelog.html', 'case-study.html']);
const isRecord = (rel) => RECORD_PAGES.has(rel.slice(rel.lastIndexOf('/') + 1));

// Code surfaces: comment lines are not public, and "$1" in a replacement string is a regex
// backreference, not a price.
const codeText = (s) => s.split('\n').filter((l) => !/^\s*(?:\/\/|\/?\*)/.test(l)).join('\n')
  .replace(/\$[1-9](?![\d.,])/g, ' ');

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
    add(rel, rel.endsWith('.mjs') ? codeText(text) : text);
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
    for (const m of text.matchAll(/\b(\d+)\s+domains\b/gi)) {
      if (Number(m[1]) !== domains && about(text, m.index, m[0].length)) {
        problems.push(`${rel} says the demo has "${m[0]}" but docs/demo/axios.graph.json has ${domains} domains`);
      }
    }
  }
  return problems;
}
