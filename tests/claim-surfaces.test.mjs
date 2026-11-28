// T8.1 (UX-05, QA-26, UX-24, UX-19): every claim string lives in one source, and the consistency
// gate reads every surface a stranger can see.
//
// The regression class: a claim that drifted, or was withdrawn, survives on a surface the gate
// never read. The FAQ, the JSON-LD and the llms.txt body lived as string literals in
// site/build.mjs; ROADMAP, ci-gate.md and the built llms.txt were outside PROSE_FILES; the
// launch-drafts barred-claims list guarded two drafts and nothing else. CHARTER R4 (2026-11-28)
// withdrew the 126x context ratio and the ~490k-comparisons receipt from every public surface,
// and kept the caller-recall pair only with the "v0.9.0 pilot, 4 tasks" framing.

import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { PLUGIN_ROOT, runNode, tmpDir, cleanup, writeTree } from './helpers.mjs';
import { PROSE_FILES, checkConsistency } from '../scripts/release-utils.mjs';
import {
  BARRED_CLAIMS, auditBarredClaims, auditPilotFraming, auditDemoCounts,
} from '../scripts/lib/claim-surfaces.mjs';

const read = (p) => readFileSync(join(PLUGIN_ROOT, p), 'utf8');
const product = () => JSON.parse(read('site/data/product.json'));
const demoGraph = () => JSON.parse(read('docs/demo/axios.graph.json'));

// A minimal pilot receipt, shaped like bench/experiments/efficiency-pilot.reps5-v090.json.
const PILOT = JSON.stringify({
  engine: { version: '0.9.0' },
  means: { control: { recall: 0.44 }, treatment: { recall: 0.74 } },
  perTaskAgg: [{ task: 'a' }, { task: 'b' }, { task: 'c' }, { task: 'd' }],
});

// ---- PROSE_FILES covers the surfaces UX-05 found outside the sweep ---------------------------

test('PROSE_FILES covers ROADMAP, ci-gate.md and the built llms.txt', () => {
  for (const rel of ['docs/ROADMAP.md', 'docs/ci-gate.md', 'docs/llms.txt']) {
    assert.ok(PROSE_FILES.includes(rel), `PROSE_FILES must include ${rel}`);
  }
});

// ---- the barred-claims list applies to every public surface ----------------------------------

test('the barred list carries the R4 withdrawals', () => {
  const r4 = BARRED_CLAIMS.filter((b) => b.ruling === 'R4');
  for (const s of ['126× cheaper', '126x smaller', '126 times the context size', 'a factor of 126',
    '~490k answers', '>490k', '490,000 comparisons', '490K+', '497,864 comparisons', '0 disagreements',
    'with zero disagreements']) {
    assert.ok(r4.some((b) => b.re.test(s)), `no R4 entry bars "${s}"`);
  }
  for (const s of ['1,214 bytes', '3,000 symbols', 'v0.9.0', '28 MCP tools']) {
    assert.ok(!BARRED_CLAIMS.some((b) => b.re.test(s)), `"${s}" is not a barred claim`);
  }
});

test('a planted "126× cheaper" in site/build.mjs fails the barred-claims audit', () => {
  const root = tmpDir('codeweb-barred-');
  try {
    writeTree(root, { 'site/build.mjs': "const a = 'one call replaced a grep loop: 126× cheaper';\n" });
    const problems = auditBarredClaims(root);
    assert.ok(problems.some((p) => p.startsWith('site/build.mjs') && /R4/.test(p)),
      `the planted claim is flagged against R4: ${problems.join('; ') || '(none)'}`);
  } finally { cleanup(root); }
});

test('the barred audit reads README, site content, product.json, npm and plugin descriptions, the proof strip and the built llms.txt', () => {
  const root = tmpDir('codeweb-barred-');
  try {
    writeTree(root, {
      'README.md': 'more than **490,000 times, with zero disagreements**\n',
      'site/content/index.html': '<div class="mv">126<b>×</b></div>\n',
      'site/data/product.json': JSON.stringify({ proof: { headline: [{ num: '~490k' }] },
        dontClaim: [{ instead_of: '"Finds all clones / 100% recall"', we_say: 'body-confirmed overlap' }] }),
      'package.json': JSON.stringify({ description: 'agents spend 126x fewer tokens' }),
      '.claude-plugin/plugin.json': JSON.stringify({ description: 'replaces human review' }),
      'assets/brand/proof-strip.svg': '<text>&gt;490k</text>\n',
      'docs/llms.txt': '- 126x cheaper (oracle-ab.json)\n',
    });
    const problems = auditBarredClaims(root);
    for (const rel of ['README.md', 'site/content/index.html', 'site/data/product.json', 'package.json',
      '.claude-plugin/plugin.json', 'assets/brand/proof-strip.svg', 'docs/llms.txt']) {
      assert.ok(problems.some((p) => p.startsWith(rel)), `${rel} is not audited: ${problems.join('; ')}`);
    }
    // The honesty ledger quotes what we refuse to claim; quoting the refusal is not the claim.
    assert.ok(!problems.some((p) => p.startsWith('site/data/product.json') && /recall/i.test(p)),
      'a dontClaim "instead_of" quote is not itself a claim');
  } finally { cleanup(root); }
});

// ---- the caller-recall pair carries its framing -----------------------------------------------

test('the recall pair without "v0.9.0 pilot, 4 tasks" framing fails; with it, passes', () => {
  const root = tmpDir('codeweb-pilot-');
  try {
    writeTree(root, {
      'bench/experiments/efficiency-pilot.reps5-v090.json': PILOT,
      'README.md': 'Agents found **74%** of real callers with codeweb and **44%** with grep.\n',
      'site/content/compare.html': '<h3>0.44 → 0.74</h3><p>callers found</p>\n',
    });
    const problems = auditPilotFraming(root);
    assert.ok(problems.some((p) => p.startsWith('README.md')), `README unframed: ${problems.join('; ') || '(none)'}`);
    assert.ok(problems.some((p) => p.startsWith('site/content/compare.html')), 'the decimal form needs framing too');
    writeTree(root, {
      'README.md': 'In the v0.9.0 pilot (4 tasks), agents found **74%** of real callers with codeweb and **44%** with grep.\n',
      'site/content/compare.html': '<h3>0.44 → 0.74</h3><p>callers found in the v0.9.0 pilot, 4 tasks</p>\n',
    });
    assert.deepEqual(auditPilotFraming(root), [], 'the framed pair passes');
  } finally { cleanup(root); }
});

test('the framing reads its version and task count from the receipt, not from memory', () => {
  const root = tmpDir('codeweb-pilot-');
  try {
    const five = JSON.parse(PILOT);
    five.perTaskAgg.push({ task: 'e' });
    writeTree(root, {
      'bench/experiments/efficiency-pilot.reps5-v090.json': JSON.stringify(five),
      'README.md': 'In the v0.9.0 pilot (4 tasks), agents found 74% of callers with codeweb and 44% with grep.\n',
    });
    assert.ok(auditPilotFraming(root).some((p) => /5 tasks/.test(p)),
      'a receipt with five tasks makes "4 tasks" wrong');
  } finally { cleanup(root); }
});

// ---- demo counts agree with the demo graph ----------------------------------------------------

test('a demo symbol or domain count that disagrees with docs/demo/axios.graph.json fails', () => {
  const root = tmpDir('codeweb-demo-');
  const graph = JSON.stringify({ nodes: [{ id: 'a', domain: 'x' }, { id: 'b', domain: 'y' }, { id: 'c', domain: 'y' }] });
  try {
    writeTree(root, {
      'docs/demo/axios.graph.json': graph,
      'site/data/product.json': JSON.stringify({ demo: { ogDescription: 'A real map of axios: 281 symbols, 2 domains.' } }),
      'README.md': 'a generated report for **axios** (3 symbols, 4 domains).\n',
      'docs/llms.txt': '- [Live demo](x): axios — 3 symbols, 2 domains\n',
    });
    const problems = auditDemoCounts(root);
    assert.ok(problems.some((p) => p.startsWith('site/data/product.json') && /281/.test(p) && /3 nodes/.test(p)),
      `mismatched symbol count flagged: ${problems.join('; ') || '(none)'}`);
    assert.ok(problems.some((p) => p.startsWith('README.md') && /4 domains/.test(p)), 'mismatched domain count flagged');
    assert.ok(!problems.some((p) => p.startsWith('docs/llms.txt')), 'matching counts pass');
  } finally { cleanup(root); }
});

// ---- the real repo is clean ------------------------------------------------------------------

test('the real repo: no barred claim, every recall pair framed, every demo count derived', () => {
  assert.deepEqual(auditBarredClaims(PLUGIN_ROOT), []);
  assert.deepEqual(auditPilotFraming(PLUGIN_ROOT), []);
  assert.deepEqual(auditDemoCounts(PLUGIN_ROOT), []);
});

test('checkConsistency runs the claim-surface audits', () => {
  const root = tmpDir('codeweb-cc-');
  try {
    // checkConsistency needs the version/tool-count skeleton; reuse the real files for that.
    for (const rel of ['package.json', '.claude-plugin/plugin.json', 'skills/codebase-anatomy/SKILL.md',
      'scripts/mcp-server.mjs', 'scripts/lib/tool-specs.mjs', 'site/data/product.json', 'CHANGELOG.md']) {
      writeTree(root, { [rel]: read(rel) });
    }
    writeTree(root, { 'site/build.mjs': "const a = '126× cheaper';\n" });
    const r = checkConsistency(root);
    assert.ok(r.problems.some((p) => p.startsWith('site/build.mjs') && /R4/.test(p)),
      `checkConsistency must report the barred claim: ${r.problems.join('; ')}`);
  } finally { cleanup(root); }
});

// ---- claim strings live in product.json, not in build.mjs (UX-05) ----------------------------

test('the FAQ, page metadata, llms.txt body and demo metadata come from product.json', () => {
  const p = product();
  assert.ok(Array.isArray(p.faq) && p.faq.length >= 5, 'product.json carries the FAQ');
  assert.ok(p.llms && Array.isArray(p.llms.facts), 'product.json carries the llms.txt facts');
  assert.ok(p.pages && p.pages.compare && p.pages.compare.description, 'product.json carries page metadata');
  assert.ok(p.demo && p.demo.description && p.demo.ogDescription, 'product.json carries the demo metadata');
  const build = read('site/build.mjs');
  for (const f of p.faq) assert.ok(!build.includes(f.q), `build.mjs still hardcodes the FAQ question "${f.q}"`);
  assert.doesNotMatch(build, /Key measured facts/, 'build.mjs still hardcodes the llms.txt facts');
  assert.doesNotMatch(build, /description: '[A-Z]/, 'build.mjs still hardcodes a page description');
  assert.doesNotMatch(build, /product symbols/, 'build.mjs still hardcodes the demo description');
});

// ---- the built JSON-LD and llms.txt carry the current positioning (UX-24) and the demo counts (UX-19)

const OUT = tmpDir('codeweb-claims-site-');
after(() => cleanup(OUT));
let built = null;
function build() {
  if (built) return built;
  const r = runNode(join(PLUGIN_ROOT, 'site', 'build.mjs'), ['--out', OUT]);
  assert.equal(r.status, 0, r.stderr);
  built = {
    index: readFileSync(join(OUT, 'index.html'), 'utf8'),
    llms: readFileSync(join(OUT, 'llms.txt'), 'utf8'),
  };
  return built;
}

test('the JSON-LD description and the llms.txt summary carry the tagline and the descriptor', () => {
  const { index, llms } = build();
  const p = product();
  const ld = JSON.parse(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/.exec(index)[1]);
  const app = ld.find((x) => x['@type'] === 'SoftwareApplication');
  assert.ok(app.description.includes(p.tagline), 'JSON-LD description leads with the tagline');
  assert.ok(app.description.includes(p.descriptor), 'JSON-LD description carries the descriptor');
  assert.doesNotMatch(app.description, /interactive map/i, 'the retired map-led positioning is gone');
  const quote = /^> (.+)$/m.exec(llms)[1];
  assert.ok(quote.includes(p.tagline) && quote.includes(p.descriptor), 'the llms.txt blockquote carries tagline and descriptor');
  assert.doesNotMatch(quote, /interactive map for humans/i, 'the llms.txt summary is not map-led');
  const faq = ld.find((x) => x['@type'] === 'FAQPage');
  assert.doesNotMatch(faq.mainEntity[0].acceptedAnswer.text, /maps it: every function/i, 'the first FAQ answer is not map-first');
});

test('the built llms.txt states the demo graph\'s own symbol and domain counts', () => {
  const { llms } = build();
  const g = demoGraph();
  const domains = new Set(g.nodes.map((n) => n.domain)).size;
  const line = llms.split('\n').find((l) => /Live demo/.test(l));
  assert.match(line, new RegExp(`\\b${g.nodes.length} symbols\\b`), `the demo line states ${g.nodes.length} symbols`);
  assert.match(line, new RegExp(`\\b${domains} domains\\b`), `the demo line states ${domains} domains`);
});
