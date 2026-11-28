#!/usr/bin/env node
/**
 * codeweb static site builder — zero dependencies, native Node modules only.
 *
 * Reads the published version from site/data/published-version.json and the canonical
 * product facts from site/data/product.json, renders the data-driven blocks (proof stats, tool
 * grid, evidence ledger, tiers …), bundles the design system into one same-origin
 * stylesheet, fills the templates, and writes the static site into docs/.
 *
 * Output is deterministic: same inputs -> byte-identical docs/ (see tests/site-build.test.mjs).
 * Run:  node site/build.mjs [--out <dir>]   (or: npm run build:site)
 */
import { readFileSync, writeFileSync, mkdirSync, readdirSync, copyFileSync, existsSync } from 'node:fs';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { mcpToolCount, readPublishedVersion } from '../scripts/release-utils.mjs';
import { parseArgs } from '../scripts/lib/cli.mjs';
import { clientRecipes } from '../scripts/lib/client-setup.mjs';

const SITE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(SITE, '..');
// Round 2, finding #5: `--out <dir>` redirects the whole build — tests build into temp dirs so
// `npm test` never rewrites tracked docs/ again. Argv-less callers (release.mjs, npm run
// build:site, ci.yml "Build site") stay on the committed docs/ default, gated fresh by CI.
const { opts: flags } = parseArgs(process.argv.slice(2), {
  usage: 'usage: build.mjs [--out <dir>]',
  flags: { out: { type: 'string', default: null } },
});
const DOCS = flags.out ? resolve(flags.out) : join(ROOT, 'docs');
const ASSETS = join(DOCS, 'assets');

const read = (p) => readFileSync(p, 'utf8');
const readSite = (...p) => read(join(SITE, ...p));

const product = JSON.parse(readSite('data', 'product.json'));
// COMPREHENSION C1: a tool card without a description once rendered the literal word
// "undefined" on the live product page. Missing data fails the build, not the visitor.
for (const phase of product.toolPhases) {
  for (const t of phase.tools) {
    if (!t.desc) throw new Error(`product.json: tool "${t.name}" has no desc`);
  }
}
// UX-02: the site advertises the version npm serves, not package.json. A version bump lands on
// main before npm has it (0.16.1 never reached npm, and the start page pinned it anyway). The
// release job moves this stamp only after `npm view` confirms the publish.
const VERSION = readPublishedVersion(ROOT);
// OPS-21: the footer year is the newest RELEASED changelog date, never the build clock. A
// clock-derived year made every fresh build differ from the committed docs/ on 1 January, so
// ci.yml's "Committed site is fresh" went red on every PR until someone rebuilt by hand.
const YEAR = (() => {
  const md = join(ROOT, 'CHANGELOG.md');
  const m = existsSync(md) && read(md).match(/^## \[\d[^\]]*\] - (\d{4})-\d{2}-\d{2}/m);
  if (!m) throw new Error('build: CHANGELOG.md has no dated release heading to take the footer year from');
  return m[1];
})();
const BASE = product.pagesBase.replace(/\/?$/, '/');
// #3 (IMPROVEMENTS.md): the tool/language counts in site prose derive from the same sources the
// consistency gate audits — {{toolCount}}/{{langCount}} in content, ${TOOLS}/${LANGS} here —
// so the homepage physically can't understate the surface again.
const TOOLS = mcpToolCount(ROOT);
const LANGS = product.languages.length;

// ---------------------------------------------------------------- helpers
function fill(tpl, vars) {
  const out = tpl.replace(/\{\{([a-zA-Z_]+)\}\}/g, (m, k) => (k in vars ? vars[k] : m));
  const leftover = out.match(/\{\{[a-zA-Z_]+\}\}/);
  if (leftover) throw new Error(`build: unfilled placeholder ${leftover[0]}`);
  return out;
}
const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

function renderSetupRecipes() {
  return `<label for="setup-client">MCP client</label>
    <select id="setup-client">${clientRecipes.map(r => `<option value="${esc(r.id)}">${esc(r.label)}</option>`).join('')}</select>
    ${clientRecipes.map(r => `<div class="setup-recipe" data-setup-client="${esc(r.id)}" data-config-path="${esc(r.configPath).replace(/"/g, '&quot;')}">
      <h3>${esc(r.label)}</h3>
      <p>Add the ${esc(r.format)} entry to <code>${esc(r.configPath)}</code>. Merge it with existing settings.</p>
      <pre tabindex="0" aria-label="${esc(r.label)} recipe"><code>${esc(r.content)}</code></pre>
      <button type="button" class="btn" data-copy-recipe hidden>Copy recipe</button>
      <p role="status" aria-live="polite"></p>
    </div>`).join('')}`;
}

// ---------------------------------------------------------------- renderers (product.json -> HTML)
function renderStats() {
  return product.proof.headline.map((s) => `
      <div class="stat">
        <div class="num">${s.num}</div>
        <div class="label">${s.label}</div>
        <div class="src">${s.src}</div>
      </div>`).join('');
}

// per-phase schematic glyph — what this phase does to the graph (geometry from tokens)
const PHASE_GLYPH = {
  structural: `<svg viewBox="0 0 220 120" fill="none" aria-hidden="true"><g stroke="var(--line)" stroke-width="1.6"><path class="flow-dash" d="M44 34 100 60"/><path class="flow-dash" d="M44 86 100 60"/><path d="M100 60 168 38"/><path d="M100 60 168 82"/></g><g fill="var(--phase)"><circle cx="44" cy="34" r="6"/><circle cx="44" cy="86" r="6"/><circle cx="100" cy="60" r="10"/></g><g fill="var(--faint)"><circle cx="168" cy="38" r="6"/><circle cx="168" cy="82" r="6"/></g><text x="44" y="18" fill="var(--phase)" font-size="11" font-family="var(--font-mono)" text-anchor="middle">callers</text><text x="168" y="104" fill="var(--faint)" font-size="11" font-family="var(--font-mono)" text-anchor="middle">callees</text></svg>`,
  write: `<svg viewBox="0 0 220 120" fill="none" aria-hidden="true"><rect x="30" y="42" width="64" height="36" rx="5" fill="var(--panel)" stroke="var(--phase)" stroke-dasharray="4 3"/><text x="62" y="64" fill="var(--phase)" font-size="11" font-family="var(--font-mono)" text-anchor="middle">new()</text><rect x="126" y="42" width="64" height="36" rx="5" fill="var(--panel)" stroke="var(--line)"/><text x="158" y="64" fill="var(--muted)" font-size="11" font-family="var(--font-mono)" text-anchor="middle">exists()</text><circle cx="110" cy="28" r="11" fill="none" stroke="var(--phase)" stroke-width="1.5"/><text x="110" y="32" fill="var(--phase)" font-size="13" font-family="var(--font-mono)" text-anchor="middle">≈</text><path class="flow-dash" d="M94 60 126 60" stroke="var(--phase)" stroke-width="1.6"/></svg>`,
  review: `<svg viewBox="0 0 220 120" fill="none" aria-hidden="true"><g stroke="var(--hi)" stroke-width="1.4"><path class="flow-dash" d="M110 60 60 32"/><path class="flow-dash" d="M110 60 56 78"/><path class="flow-dash" d="M110 60 78 100"/></g><circle cx="110" cy="60" r="24" fill="none" stroke="var(--hi)" stroke-width="1" opacity=".35"/><g fill="var(--hi)"><circle cx="110" cy="60" r="10"/><circle cx="60" cy="32" r="6"/><circle cx="56" cy="78" r="6"/><circle cx="78" cy="100" r="6"/></g><text x="150" y="56" fill="var(--hi)" font-size="11" font-family="var(--font-mono)">blast</text><text x="150" y="70" fill="var(--hi)" font-size="11" font-family="var(--font-mono)">radius</text></svg>`,
  optimize: `<svg viewBox="0 0 220 120" fill="none" aria-hidden="true"><g fill="var(--phase)"><circle cx="44" cy="42" r="8"/><circle cx="44" cy="82" r="8"/></g><g stroke="var(--line)" stroke-width="1.5"><path class="flow-dash" d="M52 42 120 62"/><path class="flow-dash" d="M52 82 120 62"/></g><circle cx="138" cy="62" r="13" fill="var(--phase)"/><path d="M120 62 126 62" stroke="var(--phase)"/><text x="138" y="40" fill="var(--muted)" font-size="11" font-family="var(--font-mono)" text-anchor="middle">merge</text><path d="M166 62 188 62" stroke="var(--faint)" stroke-width="1.4" marker-end=""/><text x="186" y="58" fill="var(--good)" font-size="11" font-family="var(--font-mono)" text-anchor="end">−LOC</text></svg>`,
  freshness: `<svg viewBox="0 0 220 120" fill="none" aria-hidden="true"><path class="flow-spin" d="M110 28 A32 32 0 1 1 82 44" stroke="var(--phase)" stroke-width="2.4" fill="none" stroke-linecap="round"/><path d="M110 24 L110 36 L120 30 Z" fill="var(--phase)"/><circle cx="110" cy="60" r="9" fill="var(--phase)"/><text x="110" y="108" fill="var(--muted)" font-size="11" font-family="var(--font-mono)" text-anchor="middle">re-extract on edit</text></svg>`,
  meta: `<svg viewBox="0 0 220 120" fill="none" aria-hidden="true"><g stroke="var(--line)" stroke-width="1.4" fill="var(--panel)"><rect x="24" y="26" width="64" height="64" rx="5"/><rect x="132" y="26" width="64" height="64" rx="5"/></g><g fill="var(--muted)"><circle cx="44" cy="48" r="4"/><circle cx="68" cy="64" r="4"/></g><g fill="var(--phase)"><circle cx="152" cy="48" r="4"/><circle cx="176" cy="64" r="4"/><circle cx="160" cy="78" r="4"/></g><path class="flow-dash" d="M92 58 128 58" stroke="var(--phase)" stroke-width="1.6"/><text x="110" y="50" fill="var(--phase)" font-size="12" font-family="var(--font-mono)" text-anchor="middle">Δ</text></svg>`,
};

function renderToolPhases() {
  const ph = product.toolPhases;
  const rail = ph.map((p, i) => `<button class="te-station${i === 0 ? ' active' : ''}" type="button" role="tab" aria-selected="${i === 0}" data-te="${i}" style="--phase:${p.color}">
        <span class="te-step">0${i + 1}</span>
        <span class="te-title">${p.title}</span>
        <span class="te-badge">${p.tools.length}</span>
      </button>`).join('\n      ');
  const panels = ph.map((p, i) => `<div class="te-panel${i === 0 ? ' active' : ''}" data-te-panel="${i}" role="tabpanel" style="--phase:${p.color}">
        <div class="te-viz">${PHASE_GLYPH[p.key] || ''}</div>
        <div class="te-detail">
          <p class="te-blurb">${p.blurb}</p>
          <div class="te-tools">
            ${p.tools.map((t) => `<div class="te-tool"><span class="te-name">${t.name}</span><span class="te-desc">${t.desc}</span></div>`).join('\n            ')}
          </div>
        </div>
      </div>`).join('\n      ');
  return `<div class="tool-explorer">
      <div class="te-rail" role="tablist" aria-label="codeweb tool phases, in edit-loop order">
      ${rail}
      </div>
      <div class="te-stack">
      ${panels}
      </div>
    </div>`;
}

function renderTiers() {
  return `<div class="grid cols-2">${product.tiers.map((tr) => `
    <div class="card">
      <div class="eyebrow">${tr.tier} — ${tr.theme}</div>
      <ul class="kicker-list">
        ${tr.features.map((f) => `<li><span class="dot"></span><span><strong>${f.id} · ${f.name}</strong> — ${f.desc}</span></li>`).join('\n        ')}
      </ul>
    </div>`).join('')}</div>`;
}

function renderModes() {
  return `<div class="grid cols-2">${product.modes.map((m) => `
    <div class="card">
      <h3>${m.title}</h3>
      <p>${m.desc}</p>
    </div>`).join('')}</div>`;
}

function renderLedger() {
  const label = { validated: 'Validated', preliminary: 'Preliminary', null: 'Null (honest)' };
  return `<table class="ledger">
    <thead><tr><th>Claim</th><th>Result</th><th>Sample</th><th>Evidence</th><th>Status</th></tr></thead>
    <tbody>
      ${product.claims.map((c) => `<tr>
        <td class="claim">${c.claim}</td>
        <td class="num">${c.metric}</td>
        <td class="muted">${c.sample}</td>
        <td class="src">${c.source}</td>
        <td><span class="chip chip-${c.tag}">${label[c.tag]}</span></td>
      </tr>`).join('\n      ')}
    </tbody>
  </table>`;
}

function renderDontClaim() {
  return `<ul>${product.dontClaim.map((d) => `<li><strong>${d.instead_of}</strong> → ${d.we_say}</li>`).join('')}</ul>`;
}

function renderLanguages() {
  return product.languages.map((l) => `<span class="chip">${l}</span>`).join(' ');
}
function renderLanguagesInline() {
  const ls = product.languages;
  return ls.length > 1 ? `${ls.slice(0, -1).join(', ')}, and ${ls[ls.length - 1]}` : ls[0];
}

function renderPhilosophy() {
  return `<ul class="kicker-list">${product.philosophy.map((p) => `<li><span class="dot"></span><span>${p}</span></li>`).join('')}</ul>`;
}

const PIPELINE = [
  { n: '01', t: 'extract', d: `Deterministic atomic nodes + edges across ${LANGS} languages (optional AST tier sharpens dispatch).` },
  { n: '02', t: 'cluster', d: 'Group nodes into semantic domains.' },
  { n: '03', t: 'overlap', d: 'Body-confirm cross-domain duplication and rank it.' },
  { n: '04', t: 'render', d: `A self-contained interactive map + ${TOOLS} agent tools.` },
];
function renderPipeline() {
  return `<div class="pipeline">${PIPELINE.map((s) => `
    <div class="stage"><div class="n">${s.n}</div><h4>${s.t}</h4><p>${s.d}</p></div>`).join('')}</div>`;
}

// changelog: filled in by the changelog system (CHANGELOG.md). Empty until then.
// Releases 0.10.0 and earlier live in docs/changelog-archive.md (T5.5 / OPS-30: the shipped
// CHANGELOG stays short); the page renders the archive's versions after the current file's.
function renderChangelogBody() {
  const md = join(ROOT, 'CHANGELOG.md');
  if (!existsSync(md)) return '<p class="muted">Changelog coming with the next tagged release.</p>';
  const archive = join(ROOT, 'docs', 'changelog-archive.md');
  const older = existsSync(archive) ? read(archive).replace(/^[\s\S]*?(?=^## )/m, '') : ''; // drop the archive's own preamble
  return changelogToHtml(read(md) + (older ? '\n' + older : ''));
}

// minimal, deterministic Keep-a-Changelog -> HTML (no markdown dependency).
// Skips the document title + preamble (the page has its own intro), the [Unreleased] section and
// the link-reference definitions at the foot of the file. OPS-21: rendering [Unreleased] meant
// every PR that added a changelog line also had to rebuild docs/, and each one that forgot went
// red on "Committed site is fresh". The site documents released versions; release.mjs rolls
// [Unreleased] into a dated section and rebuilds the site in the same step.
function changelogToHtml(md) {
  const lines = md.split(/\r?\n/);
  const out = [];
  let inList = false;
  let started = false; // begin only at the first version heading
  let skipping = false; // inside [Unreleased]
  const closeList = () => { if (inList) { out.push('</ul>'); inList = false; } };
  const inline = (s) => esc(s)
    .replace(/\[([^\]]+)\]\(([^)]+)\)/g, '<a href="$2" rel="noopener">$1</a>')
    .replace(/`([^`]+)`/g, '<code>$1</code>')
    .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
    // Changelog text is inserted into a page that still passes the {{placeholder}} fill — a
    // literal "{{" in an entry would read as an unfilled token and fail the build (it did once).
    .replace(/\{\{/g, '&#123;&#123;');
  for (const ln of lines) {
    if (/^##\s+\[Unreleased\]/i.test(ln)) { started = true; skipping = true; closeList(); continue; }
    if (/^##\s+/.test(ln)) { started = true; skipping = false; closeList(); out.push(`<h2 class="cl-ver">${inline(ln.replace(/^##\s+/, ''))}</h2>`); continue; }
    if (!started || skipping) continue;
    if (/^\[[^\]]+\]:\s+\S+/.test(ln)) continue; // link-reference definition
    if (/^###\s+/.test(ln)) { closeList(); out.push(`<h3 class="cl-grp">${inline(ln.replace(/^###\s+/, ''))}</h3>`); }
    else if (/^\s*[-*]\s+/.test(ln)) { if (!inList) { out.push('<ul>'); inList = true; } out.push(`<li>${inline(ln.replace(/^\s*[-*]\s+/, ''))}</li>`); }
    else if (ln.trim() === '') { closeList(); }
    else { closeList(); out.push(`<p>${inline(ln.replace(/^_|_$/g, ''))}</p>`); }
  }
  closeList();
  return out.join('\n');
}

// ---------------------------------------------------------------- page assembly
const blocks = () => ({
  version: VERSION,
  year: YEAR,
  toolCount: String(TOOLS),
  langCount: String(LANGS),
  tagline: product.tagline,
  descriptor: product.descriptor,
  setup_recipes: renderSetupRecipes(),
  setup_command: `npx -y @ghostlygawd/codeweb setup --client ${clientRecipes[0].id}`,
  doctor_command: `npx -y @ghostlygawd/codeweb doctor --client ${clientRecipes[0].id} --config ${clientRecipes[0].configPath}`,
  elevator: product.elevator,
  repo: product.repo,
  headline_stats: renderStats(),
  tool_phases: renderToolPhases(),
  tiers: renderTiers(),
  modes: renderModes(),
  claim_ledger: renderLedger(),
  dont_claim: renderDontClaim(),
  languages: renderLanguages(),
  languages_inline: renderLanguagesInline(),
  philosophy: renderPhilosophy(),
  pipeline: renderPipeline(),
  changelog_body: renderChangelogBody(),
  faq: renderFaq(),
});

const baseTpl = readSite('templates', 'base.html');
const navTpl = readSite('templates', 'nav.html');
const footerTpl = readSite('templates', 'footer.html');

function nav(active) {
  return navTpl.replace(`data-nav="${active}"`, `data-nav="${active}" aria-current="page"`);
}

// SEO F7: keep the brand, append the CATEGORY — nobody searches "living map"; they search
// "codebase map", "call graph", "MCP server". Titles/descriptions carry both vocabularies.
const PAGES = [
  { slug: 'index', nav: 'home', title: 'codeweb — structural checks and call graph MCP tools for AI code changes', ogTitle: `codeweb — ${product.tagline}`, description: product.elevator },
  { slug: 'product', nav: 'product', title: `${TOOLS} MCP tools & the CI structural gate — codeweb`, ogTitle: 'codeweb — one graph, two interfaces', description: `The ${TOOLS} deterministic MCP tools, the Tier 0–3 feature map, ${LANGS}-language call/import graph extraction, and the CI gate that fails a PR when an edit makes the structure worse.` },
  { slug: 'research', nav: 'research', title: 'Research, benchmarks & the honest claim ledger — codeweb', ogTitle: 'codeweb — the evidence', description: 'A pre-registered effectiveness study (32 checks, all 32 passing), an efficiency pilot, and an honest claim ledger: what is validated, what is preliminary, and what is a null result.' },
  { slug: 'start', nav: 'start', title: 'Get started — install the codebase-map plugin, npx, or MCP server — codeweb', ogTitle: 'Get started with codeweb', description: 'Install codeweb as a Claude Code plugin, run the npx one-liner, or register the MCP server for Cursor/Windsurf. Free & MIT; runs entirely on your machine; Node ≥ 22.' },
  { slug: 'changelog', nav: 'changelog', title: 'Changelog — codeweb', ogTitle: 'codeweb changelog', description: 'Every release, capability, benchmark, and fix — kept in lock-step with the product under Keep a Changelog and Semantic Versioning.' },
  // SEO F8: the one genuinely link-worthy story, promoted from stranded raw markdown to a page.
  { slug: 'case-study', nav: 'research', title: 'Historical technical example: mapping axios — codeweb', ogTitle: 'Case study: codeweb maps axios', description: 'July 2026 technical record of axios v1.18.1: three body-confirmed duplication findings. Historical counts differ from the current demo; no maintainer acceptance is recorded.' },
  // The support page. Free-forever contract first; sponsors get featured placement — no cost
  // claims (CHARTER.md C7 ruled the old "funds the benchmark spend" story fabricated).
  { slug: 'support', nav: 'support', title: 'Support codeweb — sponsorship & org support — codeweb', ogTitle: 'Support codeweb', description: 'Everything local is free forever. Sponsoring supports the project, and sponsors get featured placement in the README and on the site. Org support by email.' },
  // The two commercial surfaces, quoting CHARTER.md § "The boundary: free forever / Teams"
  // (ratified 2026-08-17). The boundary page is the contract; pricing states the intent the
  // charter ratified. Both are the receipt for the other — keep them linked, never contradictory.
  { slug: 'boundary', nav: 'boundary', title: 'Free forever / Teams — where the paid line sits — codeweb', ogTitle: 'codeweb — free forever, and where the paid line sits', description: 'The ratified boundary: anything that runs on one laptop against one repo is free forever (MIT, no accounts, no telemetry, no license keys); money buys hosting, multi-repo aggregation, and human attention.' },
  { slug: 'pricing', nav: 'pricing', title: 'codeweb Teams pricing — €10 per active author, flat and unlimited — codeweb', ogTitle: 'codeweb Teams — €10 per active author per month', description: 'Planned codeweb Teams pricing: €10 per active author per month, flat — unlimited repos, PRs, and gate runs, with no credits or per-review metering. An active author committed on a gated default branch in the trailing 90 days.' },
  // The two launch surfaces (COMPETITIVE.md §3.2 stake #2 and §4 Bet 1). Both are claim-dense by
  // design, so both ride PROSE_FILES and are pinned value-by-value in tests/launch-pages.test.mjs.
  { slug: 'lsp', nav: 'lsp', title: 'codeweb vs a language server (LSP) — why a whole-graph map — codeweb', ogTitle: 'codeweb vs LSP — one hop, or the whole graph', description: 'A language server answers one hop on demand; codeweb builds one deterministic whole-graph artifact. Transitive impact, duplication, dead code, and the diffable snapshot a CI gate needs — each with the committed benchmark that produced its number.' },
  { slug: 'compare', nav: 'compare', title: 'codeweb vs grep and one-hop lookups — every number regenerable — codeweb', ogTitle: 'codeweb vs the way agents find code today', description: 'A comparison where every number traces to a committed, re-runnable benchmark: +0.31 caller recall at equal token cost, 126x smaller measured context size than a simulated grep loop, 0 disagreements over 497,864 independent checks — and the results that did not replicate, dropped.' },
  // Operator dashboard: completed npm download counts, drawn client-side from api.npmjs.org.
  // Built and served for the README chart, but excluded from site navigation and the sitemap.
  { slug: 'downloads', nav: 'home', unlisted: true, title: 'npm downloads — codeweb', ogTitle: 'codeweb npm downloads', description: 'Completed daily npm downloads of @ghostlygawd/codeweb, with a three-day lag guard for incomplete registry data.' },
];

// SEO F10: one SoftwareApplication block, filled from the same derived vars as everything else —
// the machine-readable tie between the site, the repo, and the npm package.
const JSONLD = JSON.stringify({
  '@context': 'https://schema.org',
  '@type': 'SoftwareApplication',
  name: 'codeweb',
  applicationCategory: 'DeveloperApplication',
  operatingSystem: 'Windows, macOS, Linux (Node.js >= 22)',
  softwareVersion: VERSION,
  description: `Deterministic call/import graph of your codebase — ${TOOLS} MCP tools for coding agents plus a self-contained interactive map. Runs entirely locally; reads code, never executes it.`,
  offers: { '@type': 'Offer', price: '0', priceCurrency: 'USD' },
  license: 'https://opensource.org/licenses/MIT',
  codeRepository: 'https://github.com/GhostlyGawd/codeweb',
  url: 'https://codeweb-hq.github.io/codeweb/',
  sameAs: ['https://github.com/GhostlyGawd/codeweb', 'https://www.npmjs.com/package/@ghostlygawd/codeweb'],
});

// GEO: answer-first content. One FAQ table renders both the homepage section and the FAQPage
// JSON-LD, so page and schema can't drift. Every answer reuses ratified copy and measured
// numbers (product.json, CHARTER.md invariants, start-page install commands) — nothing new.
const FAQ = [
  { q: 'What is codeweb?',
    a: `codeweb is an MCP server and Claude Code plugin that reads your code and maps it: every function, and every call between them (~3s for 3,000 symbols). Static analysis, no LLM — the same code always produces the same map. Coding agents query the map over ${TOOLS} deterministic MCP tools; you get a self-contained interactive map. Free &amp; MIT.` },
  { q: 'What breaks if I change this function?',
    a: `The question codeweb exists to answer: <code>codeweb_impact</code> returns the blast radius — every function transitively affected by a change — before the edit is written. Measured on 30 vite symbols, one ~1KB codeweb call replaced a ~130KB grep loop: 126× cheaper.` },
  { q: 'Why do coding agents need a call graph instead of grep?',
    a: `grep misses more than half of a function's real callers, and agents break the code they can't see. In measured tests, agents found 74% of a function's real callers with the map and 44% with grep, at the same context cost (v0.9.0 pilot, better in all 5 runs).` },
  { q: 'Does codeweb send my code anywhere or execute it?',
    a: `No. codeweb runs entirely on your machine: no accounts, no telemetry, zero runtime dependencies — and it reads code, never executes it. No LLM in the analysis loop, so the same repo always yields the same graph.` },
  { q: 'Which languages does codeweb support?',
    a: `${LANGS} languages natively — ${renderLanguagesInline()} — with an agent fallback for everything else.` },
  { q: 'How do I install codeweb?',
    a: `Three ways: the Claude Code plugin (<code>/plugin marketplace add GhostlyGawd/codeweb</code>, then <code>/plugin install codeweb</code>), a one-shot map of the current repo (<code>npx -y @ghostlygawd/codeweb .</code>), or the MCP server for any MCP client (<code>claude mcp add codeweb -- npx -y -p @ghostlygawd/codeweb codeweb-mcp</code>). Node ≥ 22.` },
];
function renderFaq() {
  return `<div class="grid cols-2">${FAQ.map((f) => `
    <div class="card"><h3>${f.q}</h3><p>${f.a}</p></div>`).join('')}</div>`;
}
const stripTags = (s) => s.replace(/<[^>]+>/g, '').replace(/&amp;/g, '&');
const FAQ_LD = JSON.stringify({
  '@context': 'https://schema.org',
  '@type': 'FAQPage',
  mainEntity: FAQ.map((f) => ({
    '@type': 'Question',
    name: f.q,
    acceptedAnswer: { '@type': 'Answer', text: stripTags(f.a) },
  })),
});

function buildPage(page) {
  const contentFile = join(SITE, 'content', `${page.slug}.html`);
  if (!existsSync(contentFile)) return false;
  const content = fill(read(contentFile), blocks());
  // GRW-F9 (2026-08-16): the shared footer claims "zero third-party requests", but the downloads
  // page's whole point is a client-side read of the public npm API — its footer tells that truth
  // instead. Still no tracking anywhere; the claim just has to be literally accurate per page.
  let footer = fill(footerTpl, blocks());
  if (page.slug === 'downloads') {
    footer = footer.replace(
      'Deterministic build · zero third-party requests on this page',
      'Deterministic build · this page reads the public npm downloads API — no other third-party requests, nothing tracked',
    );
  }
  const canonical = BASE + (page.slug === 'index' ? '' : `${page.slug}.html`);
  const html = fill(baseTpl, {
    title: esc(page.title),
    description: esc(page.description),
    ogTitle: esc(page.ogTitle),
    canonical,
    ogImage: `${BASE}assets/og.jpg`,
    // The homepage carries the FAQ section, so it also carries the FAQPage schema.
    jsonld: page.slug === 'index' ? `[${JSONLD},${FAQ_LD}]` : JSONLD,
    nav: nav(page.nav),
    footer,
    content,
  });
  writeFileSync(join(DOCS, `${page.slug}.html`), html);
  return true;
}

// SEO F6 + F8: the site's first crawl path in — robots.txt (allow all, exclude the internal
// working markdown that shares the publish root) + sitemap.xml from the same PAGES table.
function emitCrawlFiles() {
  const urls = [BASE, ...PAGES.filter((p) => p.slug !== 'index' && !p.unlisted).map((p) => `${BASE}${p.slug}.html`), `${BASE}demo/`];
  writeFileSync(join(DOCS, 'robots.txt'), [
    'User-agent: *',
    'Allow: /',
    'Disallow: /*.md$',
    'Disallow: /decisions/',
    'Disallow: /specs/',
    `Sitemap: ${BASE}sitemap.xml`,
    '',
  ].join('\n'));
  writeFileSync(join(DOCS, 'sitemap.xml'), [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">',
    ...urls.map((u) => `  <url><loc>${u}</loc></url>`),
    '</urlset>',
    '',
  ].join('\n'));
  // The IndexNow ownership proof: a stable committed key, served at the site root, so the
  // deploy-time ping (.github/workflows/indexnow.yml) needs no account and no secret.
  const indexNowKey = readSite('indexnow-key.txt').trim();
  writeFileSync(join(DOCS, `${indexNowKey}.txt`), `${indexNowKey}\n`);
  emitLlmsTxt();
}

// GEO: /llms.txt — the machine-readable site guide AI answer engines and their crawlers read
// (llmstxt.org format: H1, blockquote summary, link sections). Same discipline as every other
// surface: every number below is lifted from product.json's measured claims, nothing new.
function emitLlmsTxt() {
  const langs = product.languages.join(', ');
  const pages = PAGES.filter((p) => !p.unlisted).map((p) => {
    const url = p.slug === 'index' ? BASE : `${BASE}${p.slug}.html`;
    const name = p.slug === 'index' ? 'Home' : p.title.replace(/ — codeweb$/, '');
    return `- [${name}](${url}): ${p.description}`;
  });
  writeFileSync(join(DOCS, 'llms.txt'), [
    '# codeweb',
    '',
    `> ${product.tagline} codeweb maps a repository into a deterministic call/import graph — ${TOOLS} MCP tools for coding agents (Claude Code plugin & MCP server) plus a self-contained interactive map for humans. Free & MIT; zero runtime dependencies; Node >= 22; runs entirely locally; reads code, never executes it; no LLM in the analysis loop.`,
    '',
    'Key measured facts (each traces to a published result file in the evidence ledger on the Research page):',
    `- AI agents found 74% of a function's real callers with the map vs 44% with grep, at the same context cost (efficiency-pilot.reps5-v090.json).`,
    '- "What breaks if I change this" answered at ~1KB per call vs ~130KB for a simulated grep loop — 126x cheaper (oracle-ab.json).',
    '- ~490,000 query answers checked against independent oracles, 0 disagreements (correctness-query.json).',
    '- Byte-deterministic: 1 distinct digest per repo across 20 runs on all 6 test repos (determinism.json).',
    `- ${LANGS} languages extracted natively: ${langs} (auxiliary.json).`,
    '',
    'Install:',
    '- Claude Code plugin: `/plugin marketplace add GhostlyGawd/codeweb` then `/plugin install codeweb`',
    '- One-shot map of the current repo: `npx -y @ghostlygawd/codeweb .`',
    '- MCP server (any MCP client): `claude mcp add codeweb -- npx -y -p @ghostlygawd/codeweb codeweb-mcp`',
    '',
    '## Pages',
    ...pages,
    `- [Live demo](${BASE}demo/): A real interactive codeweb map of axios — 274 product symbols, 8 domains, body-confirmed duplication findings. No mockups.`,
    '',
    '## Source & registries',
    `- [GitHub repository](${product.repo}): MIT source; benchmark harness and raw results in bench/.`,
    '- [npm package](https://www.npmjs.com/package/@ghostlygawd/codeweb): @ghostlygawd/codeweb',
    '- [MCP registry entry](https://registry.modelcontextprotocol.io/v0/servers?search=codeweb): io.github.GhostlyGawd/codeweb',
    '',
  ].join('\n'));
}

// ---------------------------------------------------------------- assets
const FAVICON = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32" fill="none">
<rect width="32" height="32" fill="#060608"/>
<path d="M24.17 8.64 A11 11 0 1 0 24.17 23.36" fill="none" stroke="#c6f24e" stroke-width="4" stroke-linecap="square"/>
<rect x="22.9" y="11.4" width="4.2" height="9.2" fill="#c6f24e"/>
</svg>`;

function copyDir(srcDir, pattern) {
  if (!existsSync(srcDir)) return;
  for (const f of readdirSync(srcDir).sort()) {
    if (pattern.test(f)) copyFileSync(join(srcDir, f), join(ASSETS, f));
  }
}

function liveMapData(graph) {
  const degree = new Map(graph.nodes.map(n => [n.id, 0]));
  for (const edge of graph.edges) {
    if (degree.has(edge.from)) degree.set(edge.from, degree.get(edge.from) + 1);
    if (degree.has(edge.to)) degree.set(edge.to, degree.get(edge.to) + 1);
  }
  const featured = new Set(['utils.js:merge', 'core/AxiosError.js:AxiosError', 'adapters/http.js:httpAdapter']);
  const selected = [...graph.nodes].sort((a, b) =>
    Number(featured.has(b.id)) - Number(featured.has(a.id)) ||
    degree.get(b.id) - degree.get(a.id) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
  ).slice(0, 70);
  const domains = [...new Set(selected.map(n => n.domain))].sort();
  const indices = new Map(selected.map((n, i) => [n.id, i]));
  const seen = new Set();
  const edges = [];
  for (const edge of graph.edges) {
    if (!indices.has(edge.from) || !indices.has(edge.to)) continue;
    const pair = [indices.get(edge.from), indices.get(edge.to)];
    const key = pair.join(':');
    if (!seen.has(key)) { seen.add(key); edges.push(pair); }
  }
  return { domains, nodes: selected.map(n => ({id: n.id, l: n.label, f: n.file, d: domains.indexOf(n.domain), loc: n.loc})), edges };
}

function buildAssets() {
  // one same-origin stylesheet, cached across pages — design system in one place
  writeFileSync(join(ASSETS, 'site.css'), `${readSite('tokens.css')}\n${readSite('styles.css')}`);
  writeFileSync(join(ASSETS, 'favicon.svg'), FAVICON);
  copyDir(join(SITE, 'assets'), /\.(js|woff2|ttf)$/);   // interactive engine + self-hosted fonts — same-origin, zero-dep
  const demoGraph = JSON.parse(read(join(ROOT, 'docs', 'demo', 'axios.graph.json')));
  const liveScript = readSite('assets', 'livemap.js').replace('/* CODEWEB_LIVE_DATA */ null', JSON.stringify(liveMapData(demoGraph)));
  writeFileSync(join(ASSETS, 'livemap.js'), liveScript);
  copyDir(join(ROOT, 'assets', 'brand'), /\.(svg|png|jpg)$/);
  copyDir(join(ROOT, 'assets', 'screens'), /\.png$/);
  const og = join(ROOT, 'assets', 'brand', 'social-preview.jpg');
  if (existsSync(og)) copyFileSync(og, join(ASSETS, 'og.jpg'));
}

// ---------------------------------------------------------------- wrap demo
// The demo is a self-contained generated artifact with its own CSS, so we inject inline-styled
// navigation (no shared stylesheet, no class collisions), guarded by a marker so re-runs are idempotent.
const MARKER = '<!--cw-nav-->';

function injectDemoNav() {
  const p = join(DOCS, 'demo', 'index.html');
  if (!existsSync(p)) return false;
  let html = read(p);
  // Migrate any PREVIOUS injection back to the bare wordmark so nav upgrades apply in place
  // (the demo html is a committed artifact — it is not regenerated by this build). A freshly
  // regenerated demo carries the template's LINKED wordmark (C3) — normalize that too.
  html = html.replace(/<!--cw-nav-->[\s\S]*?<!--\/cw-nav-->/, '<b>codeweb</b>')
    .replace(/<!--cw-nav-->[\s\S]*?Research<\/a>/, '<b>codeweb</b>') // pre-terminator format
    .replace(/<b><a href="https:\/\/github\.com\/GhostlyGawd\/codeweb"[^>]*>codeweb<\/a><\/b>/, '<b>codeweb</b>');
  if (html.includes(MARKER)) return false;
  // weave links into the report's existing 48px top bar — no layout disruption on the full-viewport app.
  // CRO C3: the demo is the property's peak-conviction surface — it finally carries the one ask,
  // and (C10) a hint chip pointing at the promised Graph view (the report's hash router handles it).
  const wm = `${MARKER}<b><a href="../index.html" style="color:inherit;text-decoration:none">codeweb</a></b>`
    + `<a href="../index.html" style="color:#8A8794;text-decoration:none;font-size:10px;font-weight:600;letter-spacing:.12em;text-transform:uppercase;margin-left:12px">Home</a>`
    + `<a href="../research.html" style="color:#8A8794;text-decoration:none;font-size:10px;font-weight:600;letter-spacing:.12em;text-transform:uppercase;margin-left:12px">Research</a>`
    + `<span style="color:#8A8794;font-size:11px;margin-left:12px;white-space:nowrap">this is <a href="https://github.com/axios/axios" style="color:#8A8794">axios</a>, mapped · <a href="#tab=graph" style="color:#C6F24E;text-decoration:none" onclick="location.hash='tab=graph';location.reload();return false">see the Graph →</a></span>`
    + `<a href="../start.html" style="background:#C6F24E;color:#060608;font-weight:700;font-size:10px;letter-spacing:.12em;text-transform:uppercase;padding:5px 12px;text-decoration:none;margin-left:14px;white-space:nowrap">Map your repo →</a>`
    + `<style>#metaTarget{display:none}</style>` // the nav line already names the repo — free the masthead for the stats
    + `<!--/cw-nav-->`;
  if (!html.includes('<b>codeweb</b>')) return false;
  html = html.replace('<b>codeweb</b>', wm);
  // SEO F5: the most-shared URL on the property unfurled as a bare grey link — no description,
  // no card image, a title that never said "axios". Replace the head's identity block wholesale
  // (markered, idempotent; any generator-era og tags are stripped so there is one authority).
  // The strip must RESTORE a bare <title> anchor — the injected block contains the title, so a
  // plain delete would leave the re-inject below with nothing to replace (the docs-fresh CI gate
  // caught exactly that: strip-without-anchor made every rebuild remove the head block).
  html = html.replace(/<!--cw-head-->[\s\S]*?<!--\/cw-head-->\n?/, '<title>codeweb — system map</title>\n')
    .replace(/^<meta (property="og:|name="(description|twitter:))[^\n]*\n?/gm, '')
    .replace(/^<link rel="canonical"[^\n]*\n?/gm, '')
    .replace(/<title>[^<]*<\/title>/,
      `<!--cw-head--><title>Live demo — axios call graph, mapped by codeweb</title>
<meta name="description" content="Click around a real codeweb map: axios, 278 product symbols across 7 domains — findings, force graph, treemap, and coupling matrix. Built read-only by the deterministic pipeline.">
<link rel="canonical" href="${BASE}demo/">
<meta property="og:type" content="website">
<meta property="og:site_name" content="codeweb">
<meta property="og:title" content="Live demo — axios, mapped by codeweb">
<meta property="og:description" content="A real interactive codeweb map of axios: 278 product symbols, 7 domains, body-confirmed duplication findings. No mockups.">
<meta property="og:url" content="${BASE}demo/">
<meta property="og:image" content="${BASE}assets/og.jpg">
<meta property="og:image:width" content="1280">
<meta property="og:image:height" content="640">
<meta property="og:image:alt" content="codeweb — interactive call-graph map of a codebase">
<meta name="twitter:card" content="summary_large_image"><!--/cw-head-->`);
  writeFileSync(p, html);
  return true;
}

// ---------------------------------------------------------------- run
function main() {
  mkdirSync(ASSETS, { recursive: true });
  buildAssets();
  let n = 0;
  for (const p of PAGES) if (buildPage(p)) n++;
  emitCrawlFiles(); // F6: robots.txt + sitemap.xml, derived from the same PAGES table
  const wrapped = [injectDemoNav() && 'demo'].filter(Boolean);
  process.stdout.write(`codeweb site: built ${n} page(s) + assets into ${DOCS} (v${VERSION})\n`);
  if (wrapped.length) process.stdout.write(`  wrapped with shared nav: ${wrapped.join(', ')}\n`);
}
main();
