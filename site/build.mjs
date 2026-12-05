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
import { readFileSync, writeFileSync, mkdirSync, readdirSync, copyFileSync, existsSync, rmSync } from 'node:fs';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { mcpToolCount, readPublishedVersion } from '../scripts/release-utils.mjs';
import { parseArgs } from '../scripts/lib/cli.mjs';
import { clientRecipes, npxCommand, packageSpec } from '../scripts/lib/client-setup.mjs';
import { imageSize } from './image-size.mjs';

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
// UX-19: the demo's symbol and domain counts come from the demo graph itself, so no surface can
// state a different number than the artifact it describes.
const DEMO_GRAPH = JSON.parse(read(join(ROOT, 'docs', 'demo', 'axios.graph.json')));
const DEMO_SYMBOLS = DEMO_GRAPH.nodes.length;
const DEMO_DOMAINS = new Set(DEMO_GRAPH.nodes.map((n) => n.domain)).size;
// UX-29: og:image declared 1280x640 while the shipped card is 1774x887. The size comes from the
// file now, so a re-exported card can't drift from what the page claims.
const OG_SOURCE = join(ROOT, 'assets', 'brand', 'social-preview.jpg');
const OG_SIZE = imageSize(readFileSync(OG_SOURCE));

// ---------------------------------------------------------------- helpers
function fill(tpl, vars) {
  const out = tpl.replace(/\{\{([a-zA-Z_]+)\}\}/g, (m, k) => (k in vars ? vars[k] : m));
  const leftover = out.match(/\{\{[a-zA-Z_]+\}\}/);
  if (leftover) throw new Error(`build: unfilled placeholder ${leftover[0]}`);
  return out;
}
const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
// T8.5: a value inside a double-quoted attribute also escapes " — otherwise a quote in a
// product.json description ends the attribute early.
const escAttr = (s) => esc(s).replace(/"/g, '&quot;');
// UX-05: claim strings (page metadata, FAQ, JSON-LD, llms.txt, demo metadata) live in
// product.json, where the consistency gate reads them. They name derived facts by placeholder.
const copyVars = () => ({
  version: VERSION, // T5.6: npx recipes in product.json pin @{{version}}, the version npm serves
  toolCount: String(TOOLS),
  langCount: String(LANGS),
  tagline: product.tagline,
  descriptor: product.descriptor,
  elevator: product.elevator,
  repo: product.repo,
  languages_inline: renderLanguagesInline(),
  languages_list: product.languages.join(', '),
  demoSymbols: String(DEMO_SYMBOLS),
  demoDomains: String(DEMO_DOMAINS),
});
const copy = (s) => fill(s, copyVars());

function renderSetupRecipes() {
  return `<label for="setup-client">MCP client</label>
    <select id="setup-client" data-package="${esc(packageSpec())}">${clientRecipes.map(r => `<option value="${esc(r.id)}">${esc(r.label)}</option>`).join('')}</select>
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
  const label = { validated: 'Validated', preliminary: 'Preliminary', null: 'Null (honest)', withdrawn: 'Withdrawn' };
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
  // UX-33: the full history is one 200 KB page. The newest OPEN_RELEASES stay expanded; each older
  // release is a collapsed <details> whose summary is its version heading.
  const OPEN_RELEASES = 3;
  let releases = 0;
  let inDetails = false;
  // UX-33: a bullet or paragraph that wraps over several source lines is ONE element. Each wrapped
  // line used to render as its own <p>, which split most entries in two and broke any `code`,
  // **bold** or [link](url) span that crossed a line. The block's text is buffered until it ends.
  let block = null; // { tag: 'li' | 'p', text }
  const flush = () => {
    if (!block) return;
    const text = block.tag === 'p' ? block.text.replace(/^_|_$/g, '') : block.text;
    out.push(`<${block.tag}>${inline(text)}</${block.tag}>`);
    block = null;
  };
  const closeList = () => { flush(); if (inList) { out.push('</ul>'); inList = false; } };
  const closeDetails = () => { if (inDetails) { out.push('</details>'); inDetails = false; } };
  const inline = (s) => esc(s)
    .replace(/\[([^\]]+)\]\(([^)]+)\)/g, '<a href="$2" rel="noopener">$1</a>')
    .replace(/`([^`]+)`/g, '<code>$1</code>')
    .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
    // Changelog text is inserted into a page that still passes the {{placeholder}} fill — a
    // literal "{{" in an entry would read as an unfilled token and fail the build (it did once).
    .replace(/\{\{/g, '&#123;&#123;');
  for (const ln of lines) {
    if (/^##\s+\[Unreleased\]/i.test(ln)) { started = true; skipping = true; closeList(); continue; }
    if (/^##\s+/.test(ln)) {
      started = true; skipping = false; closeList(); closeDetails();
      const heading = `<h2 class="cl-ver">${inline(ln.replace(/^##\s+/, ''))}</h2>`;
      if (++releases > OPEN_RELEASES) { out.push(`<details class="cl-old"><summary>${heading}</summary>`); inDetails = true; }
      else out.push(heading);
      continue;
    }
    if (!started || skipping) continue;
    if (/^\[[^\]]+\]:\s+\S+/.test(ln)) continue; // link-reference definition
    if (/^###\s+/.test(ln)) { closeList(); out.push(`<h3 class="cl-grp">${inline(ln.replace(/^###\s+/, ''))}</h3>`); }
    else if (/^\s*[-*]\s+/.test(ln)) { flush(); if (!inList) { out.push('<ul>'); inList = true; } block = { tag: 'li', text: ln.replace(/^\s*[-*]\s+/, '') }; }
    else if (ln.trim() === '') { closeList(); }
    else if (block && (block.tag === 'p' || /^\s/.test(ln))) block.text += ` ${ln.trim()}`; // a wrapped line
    else { closeList(); block = { tag: 'p', text: ln }; }
  }
  closeList();
  closeDetails();
  return out.join('\n');
}

// ---------------------------------------------------------------- page assembly
const blocks = () => ({
  version: VERSION,
  year: YEAR,
  toolCount: String(TOOLS),
  langCount: String(LANGS),
  demoSymbols: String(DEMO_SYMBOLS),
  demoDomains: String(DEMO_DOMAINS),
  tagline: product.tagline,
  descriptor: product.descriptor,
  setup_recipes: renderSetupRecipes(),
  setup_command: `${npxCommand()} setup --client ${clientRecipes[0].id}`,
  doctor_command: `${npxCommand()} doctor --client ${clientRecipes[0].id} --config ${clientRecipes[0].configPath}`,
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
// "codebase map", "call graph", "MCP server". Titles/descriptions carry both vocabularies, and
// live in product.json `pages` (UX-05) so the claims gate reads them.
const PAGE_TABLE = [
  { slug: 'index', nav: 'home' },
  { slug: 'product', nav: 'product' },
  { slug: 'research', nav: 'research' },
  { slug: 'start', nav: 'start' },
  { slug: 'changelog', nav: 'changelog' },
  // SEO F8: the one genuinely link-worthy story, promoted from stranded raw markdown to a page.
  { slug: 'case-study', nav: 'research' },
  // The support page. Free-forever contract first; sponsors get featured placement — no cost
  // claims (CHARTER.md C7 ruled the old "funds the benchmark spend" story fabricated).
  { slug: 'support', nav: 'support' },
  // The two commercial surfaces, quoting CHARTER.md § "The boundary: free forever / Teams"
  // (ratified 2026-08-17). The boundary page is the contract; pricing states the intent the
  // charter ratified. Both are the receipt for the other — keep them linked, never contradictory.
  { slug: 'boundary', nav: 'boundary' },
  { slug: 'pricing', nav: 'pricing' },
  // The two launch surfaces (COMPETITIVE.md §3.2 stake #2 and §4 Bet 1). Both are claim-dense by
  // design, so both ride PROSE_FILES and are pinned value-by-value in tests/launch-pages.test.mjs.
  { slug: 'lsp', nav: 'lsp' },
  { slug: 'compare', nav: 'compare' },
  // Operator dashboard: completed npm download counts, drawn client-side from api.npmjs.org.
  // Built and served for the README chart, but excluded from site navigation and the sitemap.
  { slug: 'downloads', nav: 'home', unlisted: true },
];
const PAGES = PAGE_TABLE.map((p) => {
  const meta = product.pages[p.slug];
  if (!meta || !meta.title || !meta.description) throw new Error(`product.json: pages.${p.slug} needs a title and a description`);
  return { ...p, title: copy(meta.title), ogTitle: copy(meta.ogTitle || meta.title), description: copy(meta.description) };
});

// SEO F10: one SoftwareApplication block, filled from the same derived vars as everything else —
// the machine-readable tie between the site, the repo, and the npm package.
const JSONLD = JSON.stringify({
  '@context': 'https://schema.org',
  '@type': 'SoftwareApplication',
  name: 'codeweb',
  applicationCategory: 'DeveloperApplication',
  operatingSystem: 'Windows, macOS, Linux (Node.js >= 22)',
  softwareVersion: VERSION,
  // UX-24: the gate-led positioning (tagline, descriptor, elevator), not the retired map-led one.
  description: copy(product.jsonld.description),
  offers: { '@type': 'Offer', price: '0', priceCurrency: 'USD' },
  license: 'https://opensource.org/licenses/MIT',
  codeRepository: 'https://github.com/codeweb-hq/codeweb',
  url: 'https://codeweb-hq.github.io/codeweb/',
  sameAs: ['https://github.com/codeweb-hq/codeweb', 'https://www.npmjs.com/package/@ghostlygawd/codeweb'],
});

// GEO: answer-first content. One FAQ table renders both the homepage section and the FAQPage
// JSON-LD, so page and schema can't drift. The questions and answers live in product.json (UX-05).
const FAQ = product.faq.map((f) => ({ q: f.q, a: copy(f.a) }));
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
    description: escAttr(page.description),
    // UX-22: an unlisted page (the operator's downloads dashboard) stays out of search results.
    robotsMeta: page.unlisted ? '<meta name="robots" content="noindex">\n' : '',
    ogImageWidth: String(OG_SIZE.width),
    ogImageHeight: String(OG_SIZE.height),
    ogTitle: escAttr(page.ogTitle),
    canonical,
    ogImage: `${BASE}assets/og.jpg`,
    // The homepage carries the FAQ section, so it also carries the FAQPage schema.
    jsonld: page.slug === 'index' ? `[${JSONLD},${FAQ_LD}]` : JSONLD,
    nav: nav(page.nav),
    footer,
    content,
  });
  writeFileSync(join(DOCS, `${page.slug}.html`), finishMarkup(html, page.slug));
  return true;
}

// UX-17 + UX-28: markup rules every page follows, applied once here instead of by hand in each
// content file. A <pre> or ledger table scrolls sideways on a phone, so a keyboard user must be
// able to focus it (axe scrollable-region-focusable); a labelled one becomes a named region, because aria-label is
// prohibited on a bare <pre>. Every <img> gets the intrinsic width and height of its file, so
// the page doesn't shift as images load.
function finishMarkup(html, slug) {
  return html
    .replace(/<pre\b([^>]*)>/g, (tag, attrs) => {
      let a = attrs;
      if (!/\stabindex=/.test(a)) a += ' tabindex="0"';
      if (/\saria-label=/.test(a) && !/\srole=/.test(a)) a += ' role="region"';
      return `<pre${a}>`;
    })
    // table.ledger is display:block with overflow-x:auto (mobile robustness), so it scrolls too.
    .replace(/<table\b([^>]*\bclass="[^"]*\bledger\b[^"]*"[^>]*)>/g, (tag, attrs) => (/\stabindex=/.test(attrs) ? tag : `<table${attrs} tabindex="0">`))
    .replace(/<img\b[^>]*>/g, (tag) => {
      const src = (tag.match(/\ssrc="assets\/([\w.-]+)"/) || [])[1];
      if (!src) throw new Error(`build: ${slug}.html has an <img> outside assets/: ${tag}`);
      if (/\swidth=/.test(tag) || src.endsWith('.svg')) return tag;
      const file = assetSource(src);
      if (!file) throw new Error(`build: ${slug}.html references assets/${src}, which no asset source provides`);
      const { width, height } = imageSize(readFileSync(file));
      return tag.replace(/^<img\b/, `<img width="${width}" height="${height}"`);
    });
}

// SEO F6 + F8: the site's first crawl path in — robots.txt (allow all, exclude the internal
// working markdown that shares the publish root) + sitemap.xml from the same PAGES table.
function emitCrawlFiles() {
  const urls = [BASE, ...PAGES.filter((p) => p.slug !== 'index' && !p.unlisted).map((p) => `${BASE}${p.slug}.html`), `${BASE}demo/`];
  // UX-22: crawlers read robots.txt only at the host root, and this site lives under a project
  // path, so these rules carry that path: they are right if the file is ever served from the
  // root. They do nothing at /codeweb/robots.txt; site/publish.mjs is what keeps the working
  // docs off the deployed site, and the sitemap reaches engines through IndexNow and Search Console.
  const path = new URL(BASE).pathname;
  writeFileSync(join(DOCS, 'robots.txt'), [
    'User-agent: *',
    `Allow: ${path}`,
    `Disallow: ${path}*.md$`,
    `Disallow: ${path}decisions/`,
    `Disallow: ${path}specs/`,
    `Disallow: ${path}proposals/`,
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
// (llmstxt.org format: H1, blockquote summary, link sections). Every line comes from product.json
// `llms` and `pages` (UX-05), where the claims gate reads it; the summary is the elevator (UX-24).
function emitLlmsTxt() {
  const llms = product.llms;
  const pages = PAGES.filter((p) => !p.unlisted).map((p) => {
    const url = p.slug === 'index' ? BASE : `${BASE}${p.slug}.html`;
    const name = p.slug === 'index' ? 'Home' : p.title.replace(/ — codeweb$/, '');
    return `- [${name}](${url}): ${p.description}`;
  });
  writeFileSync(join(DOCS, 'llms.txt'), [
    '# codeweb',
    '',
    `> ${copy(llms.summary)}`,
    '',
    copy(llms.factsIntro),
    ...llms.facts.map((f) => `- ${copy(f)}`),
    '',
    'Install:',
    ...llms.install.map((l) => `- ${copy(l)}`),
    '',
    '## Pages',
    ...pages,
    `- [Live demo](${BASE}demo/): ${copy(llms.demo)}`,
    '',
    '## Source & registries',
    ...llms.sources.map((l) => `- ${copy(l)}`),
    '',
  ].join('\n'));
}

// ---------------------------------------------------------------- assets
const FAVICON = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32" fill="none">
<rect width="32" height="32" fill="#060608"/>
<path d="M24.17 8.64 A11 11 0 1 0 24.17 23.36" fill="none" stroke="#c6f24e" stroke-width="4" stroke-linecap="square"/>
<rect x="22.9" y="11.4" width="4.2" height="9.2" fill="#c6f24e"/>
</svg>`;

// UX-28: assets/ used to receive every file in assets/brand and assets/screens, so 1.4 MB that no
// page loads (banner.png, axios-blast-radius.png, …) deployed with each build. Now the build
// writes its generated assets, then copies only the files a built page or the stylesheet points
// at, and removes anything else from assets/.
const ASSET_SOURCES = [join(SITE, 'assets'), join(ROOT, 'assets', 'brand'), join(ROOT, 'assets', 'screens')];
const assetSource = (name) => ASSET_SOURCES.map((d) => join(d, name)).find((p) => existsSync(p));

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

/** Writes the generated assets; returns their names. */
function buildAssets() {
  // one same-origin stylesheet, cached across pages — design system in one place
  writeFileSync(join(ASSETS, 'site.css'), `${readSite('tokens.css')}\n${readSite('styles.css')}`);
  writeFileSync(join(ASSETS, 'favicon.svg'), FAVICON);
  const liveScript = readSite('assets', 'livemap.js').replace('/* CODEWEB_LIVE_DATA */ null', JSON.stringify(liveMapData(DEMO_GRAPH)));
  writeFileSync(join(ASSETS, 'livemap.js'), liveScript);
  copyFileSync(OG_SOURCE, join(ASSETS, 'og.jpg'));
  return ['site.css', 'favicon.svg', 'livemap.js', 'og.jpg'];
}

/** Asset names the built pages, the demo and the stylesheet point at. */
function referencedAssets() {
  const names = new Set();
  const own = (url) => !/^[a-z]+:/i.test(url) || url.startsWith(BASE);
  const htmlFiles = readdirSync(DOCS).filter((f) => f.endsWith('.html')).map((f) => join(DOCS, f));
  const demo = join(DOCS, 'demo', 'index.html');
  if (existsSync(demo)) htmlFiles.push(demo);
  for (const file of htmlFiles) {
    for (const [, value] of read(file).matchAll(/\s(?:src|href|srcset|content)="([^"]+)"/g)) {
      for (const url of value.split(',').map((c) => c.trim().split(/\s+/)[0])) {
        const m = own(url) && url.match(/(?:^|\/)assets\/([\w.-]+\.[a-z0-9]+)$/i);
        if (m) names.add(m[1]);
      }
    }
  }
  for (const [, url] of read(join(ASSETS, 'site.css')).matchAll(/url\("?([\w.-]+\.[a-z0-9]+)"?\)/gi)) names.add(url);
  return names;
}

function copyReferencedAssets(generated) {
  const keep = new Set(generated);
  for (const name of [...referencedAssets()].sort()) {
    if (keep.has(name)) continue;
    const src = assetSource(name);
    if (!src) throw new Error(`build: a page references assets/${name}, which no asset source provides`);
    copyFileSync(src, join(ASSETS, name));
    keep.add(name);
  }
  for (const f of readdirSync(ASSETS)) if (!keep.has(f)) rmSync(join(ASSETS, f), { recursive: true });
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
    .replace(/<b><a href="https:\/\/github\.com\/codeweb-hq\/codeweb"[^>]*>codeweb<\/a><\/b>/, '<b>codeweb</b>');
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
      `<!--cw-head--><title>${esc(copy(product.demo.title))}</title>
<meta name="description" content="${escAttr(copy(product.demo.description))}">
<link rel="canonical" href="${BASE}demo/">
<meta property="og:type" content="website">
<meta property="og:site_name" content="codeweb">
<meta property="og:title" content="${escAttr(copy(product.demo.ogTitle))}">
<meta property="og:description" content="${escAttr(copy(product.demo.ogDescription))}">
<meta property="og:url" content="${BASE}demo/">
<meta property="og:image" content="${BASE}assets/og.jpg">
<meta property="og:image:width" content="${escAttr(OG_SIZE.width)}">
<meta property="og:image:height" content="${escAttr(OG_SIZE.height)}">
<meta property="og:image:alt" content="codeweb — interactive call-graph map of a codebase">
<meta name="twitter:card" content="summary_large_image"><!--/cw-head-->`);
  writeFileSync(p, html);
  return true;
}

// ---------------------------------------------------------------- run
function main() {
  mkdirSync(ASSETS, { recursive: true });
  const generated = buildAssets();
  let n = 0;
  for (const p of PAGES) if (buildPage(p)) n++;
  emitCrawlFiles(); // F6: robots.txt + sitemap.xml, derived from the same PAGES table
  const wrapped = [injectDemoNav() && 'demo'].filter(Boolean);
  copyReferencedAssets(generated); // UX-28: after every page exists, so the scan sees them all
  process.stdout.write(`codeweb site: built ${n} page(s) + assets into ${DOCS} (v${VERSION})\n`);
  if (wrapped.length) process.stdout.write(`  wrapped with shared nav: ${wrapped.join(', ')}\n`);
}
main();
