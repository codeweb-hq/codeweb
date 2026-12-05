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
  BARRED_CLAIMS, auditBarredClaims, auditPilotFraming, auditDemoCounts, readerText, claimSurfaces,
  auditReceiptValues, auditSpeedClaims, auditRoadmap, auditWithdrawnFeatures,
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

// ==== T8.5 (UX-10, UX-14, UX-20, UX-21, UX-25, UX-26, UX-27, UX-35, UX-36, CLI-18, PLG-22, MCP-15) ====
//
// Each copy correction gets an assertion here so the claim cannot come back, and the T8.1 audit
// gets the hardening its verifier asked for: paraphrases of withdrawn numbers, word-number counts,
// a 490k rule that does not trip on 1,492,000, no C4 price hit on a shell `$1`, and receipt values
// checked by value on every surface.

const bench = (p) => JSON.parse(read(p));

test('T8.5: the barred list catches paraphrases of the R4 withdrawals', () => {
  const r4 = BARRED_CLAIMS.filter((b) => b.ruling === 'R4');
  for (const s of ['126-fold smaller', 'a 126 fold drop', 'a 126:1 ratio', 'with no disagreements']) {
    assert.ok(r4.some((b) => b.re.test(s)), `no R4 entry bars "${s}"`);
  }
  for (const s of ['1,492,000 bytes', '2.490,000', '11490k']) {
    assert.ok(!r4.some((b) => b.re.test(s)), `"${s}" is not the 490k receipt`);
  }
  assert.ok(r4.some((b) => b.re.test('~490k checks')), 'the 490k rule still fires on the receipt');
});

test('T8.5: the barred list carries the corrected copy (UX-20, UX-25, UX-26, UX-36, CLI-18, MCP-15)', () => {
  const barred = (s) => BARRED_CLAIMS.some((b) => b.re.test(s));
  for (const s of [
    'Parse-free extraction on the fast path', // UX-20: tree-sitter parsers are default-on when installed
    'you break less of it', // UX-25: the edit-quality experiment measured no improvement
    'The gate costs us nothing per run', 'not an expensive week — for us or for you', // UX-26: no operator ruling on hosted cost
    'at equal token cost', 'More of the callers, at the same cost', 'at equal cost', 'same spend', 'the same context spend', // UX-36
    'twice as many symbols takes approximately 1.3 times as long to map', // CLI-18: startup-dominated fit
    'codeweb never writes source', // MCP-15: codemod --write writes source from the CLI
  ]) assert.ok(barred(s), `"${s}" is not barred`);
  for (const s of ['similar total token cost', '1/3 grep\'s context cost', 'the same graph', 'never touches source']) {
    assert.ok(!barred(s), `"${s}" is allowed copy`);
  }
});

test('T8.5: a shell `$1` in Markdown code is not a C4 price; a real price still is', () => {
  const root = tmpDir('codeweb-c4-');
  try {
    writeTree(root, {
      'README.md': 'Wrap it:\n\n```sh\nrun() { codeweb "$1"; }\n```\n\nor call `cw $1` inline.\n',
      'docs/reference.md': 'Use `sed "s/x/$2/"` here.\n',
    });
    assert.deepEqual(auditBarredClaims(root).filter((p) => /C4/.test(p)), [], 'shell positionals are not prices');
    writeTree(root, { 'README.md': 'Enterprise support from $3k a year.\n' });
    assert.ok(auditBarredClaims(root).some((p) => p.startsWith('README.md') && /C4/.test(p)), 'a price in prose still fails');
  } finally { cleanup(root); }
});

test('T8.5: a word-number demo domain count ("eight domains") is checked like a digit', () => {
  const root = tmpDir('codeweb-demo-');
  try {
    writeTree(root, {
      'docs/demo/axios.graph.json': JSON.stringify({ nodes: [{ id: 'a', domain: 'x' }, { id: 'b', domain: 'y' }] }),
      'README.md': 'The axios demo spans eight domains.\n',
      'docs/llms.txt': 'The axios demo spans two domains.\n',
    });
    const problems = auditDemoCounts(root);
    assert.ok(problems.some((p) => p.startsWith('README.md') && /eight domains/.test(p)), `word count flagged: ${problems.join('; ') || '(none)'}`);
    assert.ok(!problems.some((p) => p.startsWith('docs/llms.txt')), 'a matching word count passes');
  } finally { cleanup(root); }
});

test('T8.5: every attribute site/build.mjs writes from product.json escapes double quotes', () => {
  const build = read('site/build.mjs');
  const attrs = [...build.matchAll(/content="\$\{([^}]*)\}/g)].map((m) => m[1]).filter((e) => !/^BASE\b/.test(e));
  assert.ok(attrs.length >= 3, 'the demo head interpolates product.json into content attributes');
  for (const e of attrs) assert.match(e, /^escAttr\(/, `content="\${${e}}" must use escAttr, which escapes "`);
  for (const field of ['description', 'ogTitle']) {
    assert.match(build, new RegExp(`${field}: escAttr\\(page\\.${field}\\)`), `page ${field} goes into an attribute and must use escAttr`);
  }
  const escAttrSrc = /const escAttr = ([^\n]+)/.exec(build);
  assert.ok(escAttrSrc && /&quot;/.test(escAttrSrc[1]), 'escAttr escapes " as &quot;');
});

test('T8.5: the determinism and edit-safety numbers on every surface equal their receipts', () => {
  const root = tmpDir('codeweb-values-');
  try {
    writeTree(root, {
      'bench/results/determinism.json': JSON.stringify({ perHypothesis: [{ id: 'H1', value: { R: 20, perRepo: [1, 2, 3, 4, 5, 6].map(() => ({ distinctRawDigests: 1 })) } }] }),
      'bench/results/edit-safety.json': JSON.stringify({ T: { H5: 10000, H5_cli: 120 }, perHypothesis: [{ id: 'H5', value: 0 }] }),
      'site/data/product.json': JSON.stringify({ proof: { headline: [
        { num: '1 digest', label: 'per repo across 25 runs on all 6 pinned repos' },
        { num: '0 violations', label: 'edit-safety pre-flight, 10,000 ops + 150 CLI trials' },
      ] } }),
      'README.md': 'Across **20 runs** of each of 7 pinned repositories, codeweb produced one graph digest per repository.\n',
      'assets/brand/proof-strip.svg': '<text>2 digests</text><text>per repo, 20 runs each</text>\n',
      'docs/llms.txt': '- Byte-deterministic: 1 distinct digest per repo across 20 runs on all 6 test repos.\n- 0 violations across 10,000 edit operations (edit-safety.json).\n',
    });
    const problems = auditReceiptValues(root);
    const has = (rel, re) => problems.some((p) => p.startsWith(rel) && re.test(p));
    assert.ok(has('site/data/product.json', /25 runs/), `runs gated: ${problems.join('; ') || '(none)'}`);
    assert.ok(has('site/data/product.json', /150 CLI trials/), 'CLI trials gated');
    assert.ok(has('README.md', /7 pinned repositories/), 'repo count gated');
    assert.ok(has('assets/brand/proof-strip.svg', /2 digests/), 'digest count gated');
    assert.ok(!problems.some((p) => p.startsWith('docs/llms.txt')), 'matching values pass');
  } finally { cleanup(root); }
});

test('T8.5: a "~3 s" speed claim carries its "3,000 symbols" qualifier (UX-10, CLI-18)', () => {
  const root = tmpDir('codeweb-speed-');
  try {
    writeTree(root, { 'site/content/index.html': '<span class="r"><b>ready</b> · your repo in ~3 s</span>\n' });
    assert.ok(auditSpeedClaims(root).some((p) => p.startsWith('site/content/index.html')), 'the bare hero promise fails');
    writeTree(root, { 'site/content/index.html': '<span class="r"><b>ready</b> · ~3 s for 3,000 symbols</span>\n' });
    assert.deepEqual(auditSpeedClaims(root), [], 'the qualified promise passes');
  } finally { cleanup(root); }
});

test('T8.5: the README speed claims cite cold real-repo receipts by value (CLI-18)', () => {
  const readme = readerText(read('README.md'));
  const bullet = /Map and query quickly:([\s\S]*?)(?:Understand the limits|$)/.exec(readme)[1];
  const perf = bench('bench/results/performance.json').perHypothesis.find((h) => h.id === 'H14');
  const ripgrep = perf.points.find((p) => p.label === 'repo:ripgrep');
  const pipe = bench('bench/results/benchmarks.json').pipeline;
  const scale = bench('bench/results/scale-typescript.json');
  const fmt = (n) => n.toLocaleString('en-US');
  for (const [said, why] of [
    [fmt(ripgrep.symbols), 'performance.json ripgrep symbols'],
    [`${(ripgrep.timeMs / 1000).toFixed(1)} s`, 'performance.json ripgrep median'],
    [fmt(pipe.symbols), 'benchmarks.json pipeline.symbols'],
    [`${(pipe.coldMs / 1000).toFixed(1)} s cold`, 'benchmarks.json pipeline.coldMs'],
    [fmt(scale.graph.symbols), 'scale-typescript.json graph.symbols'],
    [`${fmt(scale.graph.filesWithSymbols)} files`, 'scale-typescript.json graph.filesWithSymbols'],
    [`${(scale.pipeline.cold.totalMs / 1000).toFixed(1)} s cold`, 'scale-typescript.json pipeline.cold.totalMs'],
    [`${Math.round(scale.postOptimization.pipeline.cold.totalMs / 1000)} s`, 'scale-typescript.json postOptimization cold'],
  ]) assert.ok(bullet.includes(said), `the README speed bullet must state "${said}" (${why}): ${bullet}`);
  // The 32 s run is an earlier engine on a different host (supersededPreOptimization.note says the
  // cross-version totals are from a different host), so the copy must not call it the same host.
  assert.match(scale.supersededPreOptimization.note, /different host/, 'the receipt still records the host change');
  assert.doesNotMatch(bullet, /same host/i, 'the 32 s run was not on the same host');
  assert.match(bullet, /earlier engine version, measured on a different host/, 'and the copy says what it was');
  assert.doesNotMatch(bullet, /times as long/, 'no extrapolation from the startup-dominated fit');
});

test('T8.5: the real repo passes the receipt-value, speed, roadmap and withdrawn-feature audits', () => {
  assert.deepEqual(auditReceiptValues(PLUGIN_ROOT), []);
  assert.deepEqual(auditSpeedClaims(PLUGIN_ROOT), []);
  assert.deepEqual(auditRoadmap(PLUGIN_ROOT), []);
  assert.deepEqual(auditWithdrawnFeatures(PLUGIN_ROOT), []);
});

test('T8.5: checkConsistency runs the T8.5 audits', () => {
  const src = read('scripts/release-utils.mjs');
  for (const fn of ['auditReceiptValues', 'auditSpeedClaims', 'auditRoadmap', 'auditWithdrawnFeatures']) {
    assert.match(src, new RegExp(`problems\\.push\\(\\.\\.\\.${fn}\\(root\\)\\)`), `checkConsistency must call ${fn}`);
  }
});

test('T8.5: the hero states "~3 s for 3,000 symbols" (UX-10)', () => {
  const hero = /<div class="cmd">[\s\S]*?<\/div>/.exec(read('site/content/index.html'))[0];
  assert.match(readerText(hero), /~3 s for 3,000 symbols/);
});

test('T8.5: the report card promises only what report.html renders (UX-14)', () => {
  const card = /For humans[\s\S]*?<p>([\s\S]*?)<\/p>/.exec(read('site/content/index.html'))[1];
  const template = read('scripts/report-template.html');
  const rendersTiers = /'ready'|"ready"/.test(template.replace(/\/\/[^\n]*/g, ''));
  if (!rendersTiers && /cycle-safe|ranked/i.test(card)) {
    assert.match(card, /optimize\.md/, 'the cycle-safe tiers live in optimize.md, not the report; the card must say so');
  }
});

test('T8.5: "no LLM, same graph" is scoped to the native path, and the fallback is named (UX-20)', () => {
  const p = product();
  const langs = p.faq.find((f) => /languages/i.test(f.q)).a;
  assert.match(langs, /agent/i, 'the FAQ names the agent fallback');
  assert.match(langs, /not deterministic/i, 'and says it is not deterministic');
  for (const s of [...p.philosophy, ...p.faq.map((f) => f.a)]) {
    if (/same repo always yields the same graph/i.test(s)) assert.match(s, /native/i, `"${s}" must scope determinism to the native path`);
  }
  // Verifier (T8.5): every "no LLM" sentence on a public surface carries the native-language
  // scope, because a map your agent writes for another language is LLM-made. A sentence about the
  // checks, the gate verdict, MCP tools or queries is exempt only when it says nothing about the
  // map: those never call a model, whatever made the graph.
  const mapTalk = /analysis loop|mapping loop|pipeline|same graph|same map|same bytes|answers don.t drift|static analysis/i;
  const neverModel = /\b(?:checks?|gate|verdict|MCP tools|tools|quer(?:y|ies))\b/i;
  const unscoped = [];
  for (const [rel, text] of claimSurfaces(PLUGIN_ROOT)) {
    for (const s of text.split(/(?<=[.!?])\s+/)) {
      if (!/\bno LLM\b/i.test(s) || /native/i.test(s)) continue;
      if (!mapTalk.test(s) && neverModel.test(s)) continue;
      unscoped.push(`${rel}: "${s.trim().slice(0, 140)}"`);
    }
  }
  assert.deepEqual(unscoped, [], 'a "no LLM" sentence about mapping must be scoped to the native languages');
  for (const rel of ['site/content/index.html', 'site/content/product.html']) {
    assert.doesNotMatch(read(rel), /parse-free/i, `${rel} still says parse-free`);
    assert.doesNotMatch(read(rel), /without a heavyweight parser/i, `${rel}: tree-sitter parsers are default-on when installed`);
  }
});

test('T8.5: the axios precision in the honesty ledger is recomputed from its receipt and names the labeler (UX-21)', () => {
  const clones = product().dontClaim.find((d) => /all clones/i.test(d.instead_of)).we_say;
  const ax = bench('bench/results/detection-accuracy.json').details.H9.axios.codeweb;
  const labels = bench('bench/results/labels-axios.json');
  assert.doesNotMatch(clones, /0\.98/, 'the unsourced 0.98 is gone');
  assert.ok(clones.includes(`${ax.tp} of ${ax.findings}`), `the ledger states ${ax.tp} of ${ax.findings} findings`);
  assert.ok(clones.includes(`${ax.precisionCI.lo.toFixed(2)}–${ax.precisionCI.hi.toFixed(1)}`), 'and its 95% CI from the receipt');
  if (/claude|gpt|llm|agent/i.test(labels.labeledBy)) {
    assert.match(clones, /labeled by an AI agent/i, 'an LLM-labeled anchor says so');
  }
});

test('T8.5: the scaling claim states its fit range and points at the large-repo receipt (UX-35)', () => {
  const claim = product().claims.find((c) => /scaling/i.test(c.claim));
  const pts = bench('bench/results/performance.json').perHypothesis.find((h) => h.id === 'H14').points.filter((x) => x.includedInFit);
  const lo = Math.min(...pts.map((x) => x.symbols)).toLocaleString('en-US');
  const hi = Math.max(...pts.map((x) => x.symbols)).toLocaleString('en-US');
  assert.ok(claim.metric.includes(`fit range ${lo}–${hi} symbols`), `metric carries the fit range: ${claim.metric}`);
  assert.match(claim.metric, /startup/i, 'and says the small end is startup-dominated');
  assert.match(claim.metric, /scale-typescript\.json/, 'and points at the large-repo receipt');
});

test('T8.5: the roadmap is current against the charter and the changelog (UX-27)', () => {
  const root = tmpDir('codeweb-roadmap-');
  try {
    writeTree(root, {
      'CHANGELOG.md': '## [Unreleased]\n\n## [0.16.1] - 2026-10-31\n\n## [0.16.0] - 2026-10-02\n',
      'CHARTER.md': 'Next ends on **2027-02-28**.\n',
      'docs/ROADMAP.md': '**Refreshed 2026-09-05.**\n\n## Now — a\n\n## Now — b\n\n**0.16.0 release preparation.** x\n',
    });
    const problems = auditRoadmap(root);
    for (const re of [/2026-09-05.*2026-10-31/, /two "Now"|2 "## Now"/, /2027-02-28/, /0\.16\.0 release preparation/]) {
      assert.ok(problems.some((p) => re.test(p)), `roadmap problem ${re} reported: ${problems.join('; ')}`);
    }
    writeTree(root, { 'docs/ROADMAP.md': '**Refreshed 2026-11-28.**\n\n## Now — remediation, ends 2027-02-28\n' });
    assert.deepEqual(auditRoadmap(root), []);
  } finally { cleanup(root); }
  const roadmap = read('docs/ROADMAP.md');
  assert.doesNotMatch(roadmap, /Claude and\s*\n\s*customer benefit/, 'the orphan fragment is gone');
  for (const r of ['R1', 'Market kill criteria']) assert.ok(roadmap.includes(r), `ROADMAP follows ${r}`);
});

test('T8.5: public docs do not describe the deleted shards module as current (MCP-15)', () => {
  const root = tmpDir('codeweb-withdrawn-');
  try {
    writeTree(root, { 'docs/agent-tools-v2.md': '`lib/shards.mjs` splits a graph into per-shard subgraphs — for repos too big to hold in memory.\n' });
    assert.ok(auditWithdrawnFeatures(root).some((p) => p.startsWith('docs/agent-tools-v2.md')), 'current-tense shards claim fails');
    writeTree(root, { 'docs/agent-tools-v2.md': '`lib/shards.mjs` was deleted on 2026-07-19 (CHARTER C9).\n' });
    assert.deepEqual(auditWithdrawnFeatures(root), []);
  } finally { cleanup(root); }
  assert.ok(PROSE_FILES.includes('docs/agent-tools-v2.md'), 'its tool count rides the prose sweep');
});

// ---- T8.5 drift audit: what the 150 · Drift Audit pass found ---------------------------------

test('T8.5 drift: the README\'s "missed more than half" paraphrase of the pilot carries its framing (CHARTER R4)', () => {
  const readme = readerText(read('README.md'));
  const i = readme.indexOf('missed more than half');
  assert.ok(i > 0, 'the paraphrase is still present');
  assert.match(readme.slice(Math.max(0, i - 200), i), /v0\.9\.0 pilot \(4 tasks\)/, 'the 44% control result keeps "v0.9.0 pilot, 4 tasks"');
});

test('T8.5 drift: the plugin-directory listing description matches plugin.json, as it says it does', () => {
  const listing = read('reports/submissions/README.md');
  const block = /\*\*Description\*\* \(matches `.claude-plugin\/plugin.json`[^\n]*\n+```\n([^\n]+)\n```/.exec(listing);
  assert.ok(block, 'the listing carries a fenced description');
  assert.equal(block[1], JSON.parse(read('.claude-plugin/plugin.json')).description);
});
