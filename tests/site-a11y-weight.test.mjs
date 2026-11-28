// T10.3 (UX-16, UX-17, UX-22, UX-28, UX-29, UX-33): the public site's navigation, accessibility,
// crawl surface and page weight. Each test pins one finding against the BUILT site, built into a
// temp dir so `npm test` never rewrites tracked docs/. The axe run itself happens in a browser
// (see the task report); these are the static contracts that keep the fixes from regressing.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { PLUGIN_ROOT, runNode, tmpDir, cleanup } from './helpers.mjs';
import { imageSize } from '../site/image-size.mjs';

const BUILD = join(PLUGIN_ROOT, 'site', 'build.mjs');
const PUBLISH = join(PLUGIN_ROOT, 'site', 'publish.mjs');
const read = (...p) => readFileSync(join(PLUGIN_ROOT, ...p), 'utf8');
const cssRules = (css) => [...css.replace(/\/\*[\s\S]*?\*\//g, '').matchAll(/([^{}]*)\{([^{}]*)\}/g)];
const OUT = tmpDir('codeweb-site-a11y-');
after(() => cleanup(OUT));

let pages; // { 'index.html': html, ... } for the 12 built pages
before(() => {
  const r = runNode(BUILD, ['--out', OUT]);
  assert.equal(r.status, 0, r.stderr);
  pages = Object.fromEntries(readdirSync(OUT).filter((f) => f.endsWith('.html')).sort()
    .map((f) => [f, readFileSync(join(OUT, f), 'utf8')]));
});

const attr = (tag, name) => (tag.match(new RegExp(`\\s${name}="([^"]*)"`)) || [])[1];

// ---- UX-16: the primary nav shows on phones ------------------------------------------------------

test('UX-16: no stylesheet rule hides the primary nav links at any width', () => {
  for (const m of cssRules(read('site', 'styles.css'))) {
    const selectors = m[1].split(',').map((s) => s.trim());
    if (selectors.includes('.nav-links')) {
      assert.doesNotMatch(m[2], /display:\s*none/, `"${m[1].trim()}" hides the primary nav: ${m[2].trim()}`);
    }
  }
});

// ---- UX-17: WCAG AA contrast and keyboard rules --------------------------------------------------

function luminance(hex) {
  const c = hex.replace('#', '').match(/../g).map((x) => parseInt(x, 16) / 255)
    .map((v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
  return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
}
const contrast = (a, b) => {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
};

test('UX-17: every text token reaches 4.5:1 on every surface it sits on', () => {
  const tokens = read('site', 'tokens.css');
  const token = (name) => {
    const m = tokens.match(new RegExp(`--${name}:\\s*(#[0-9a-fA-F]{6})`));
    assert.ok(m, `tokens.css defines --${name}`);
    return m[1];
  };
  for (const text of ['fg', 'muted', 'faint']) {
    for (const surface of ['bg', 'panel', 'panel-2']) {
      const ratio = contrast(token(text), token(surface));
      assert.ok(ratio >= 4.5, `--${text} on --${surface} is ${ratio.toFixed(2)}:1, below WCAG AA 4.5:1`);
    }
  }
});

test('UX-17: every page opens with a skip link to its main landmark', () => {
  for (const [f, html] of Object.entries(pages)) {
    const body = html.slice(html.indexOf('<body>'));
    const firstLink = body.match(/<a\b[^>]*>/);
    assert.ok(firstLink, `${f} has links`);
    assert.equal(attr(firstLink[0], 'href'), '#main', `${f}: the first link in the body must skip to #main`);
    assert.match(html, /<main id="main"/, `${f} has the skip target`);
  }
});

test('UX-17: every code block is keyboard-scrollable, and a labelled one is a named region', () => {
  let seen = 0;
  for (const [f, html] of Object.entries(pages)) {
    for (const [tag] of html.matchAll(/<pre\b[^>]*>/g)) {
      seen++;
      assert.equal(attr(tag, 'tabindex'), '0', `${f}: ${tag} cannot be scrolled from the keyboard`);
      if (attr(tag, 'aria-label')) assert.equal(attr(tag, 'role'), 'region', `${f}: aria-label is prohibited on a bare <pre> (${tag})`);
    }
  }
  assert.ok(seen >= 10, `expected the site's code samples, saw ${seen}`);
});

test('UX-17: a ledger table, which scrolls sideways on a phone, is keyboard-focusable', () => {
  let seen = 0;
  for (const [f, html] of Object.entries(pages)) {
    for (const [tag] of html.matchAll(/<table\b[^>]*class="[^"]*\bledger\b[^"]*"[^>]*>/g)) {
      seen++;
      assert.equal(attr(tag, 'tabindex'), '0', `${f}: ${tag} cannot be scrolled from the keyboard`);
    }
  }
  assert.ok(seen >= 2, `expected the research and compare ledgers, saw ${seen}`);
});

test('UX-17: links inside running text are underlined, not told apart by color alone', () => {
  const rule = cssRules(read('site', 'styles.css'))
    .find((m) => /(^|,)\s*p a\b/.test(m[1]) && /text-decoration:\s*underline/.test(m[2]));
  assert.ok(rule, 'a rule underlines links in paragraphs (axe link-in-text-block)');
  for (const scope of ['li a', '.lead a']) assert.ok(rule[1].includes(scope), `the in-text link rule also covers "${scope}"`);
});

// ---- UX-22: robots, sitemap, and internal working docs ------------------------------------------

test('UX-22: robots.txt paths carry the project base path, so the file is correct wherever it is served', () => {
  const base = new URL(JSON.parse(read('site', 'data', 'product.json')).pagesBase).pathname.replace(/\/?$/, '/');
  const robots = readFileSync(join(OUT, 'robots.txt'), 'utf8');
  const disallows = robots.split('\n').filter((l) => l.startsWith('Disallow:'));
  assert.ok(disallows.length >= 3, 'robots still names the internal paths');
  for (const d of disallows) assert.ok(d.startsWith(`Disallow: ${base}`), `"${d}" ignores the ${base} base path`);
});

test('UX-22: unlisted pages are noindex, listed pages are indexable', () => {
  for (const [f, html] of Object.entries(pages)) {
    const noindex = /<meta name="robots" content="noindex">/.test(html);
    assert.equal(noindex, f === 'downloads.html', `${f}: noindex=${noindex}`);
  }
});

test('UX-22: the publish step deploys the built site and none of the internal working docs', () => {
  const dest = tmpDir('codeweb-publish-');
  try {
    const r = runNode(PUBLISH, ['--out', dest]);
    assert.equal(r.status, 0, r.stderr);
    const files = [];
    const walk = (rel) => {
      for (const e of readdirSync(join(dest, rel), { withFileTypes: true })) {
        const p = rel ? `${rel}/${e.name}` : e.name;
        if (e.isDirectory()) walk(p); else files.push(p);
      }
    };
    walk('');
    assert.deepEqual(files.filter((p) => p.endsWith('.md')), [], 'no markdown working doc is published');
    for (const dir of ['decisions/', 'specs/', 'proposals/', 'guides/', 'requirements/']) {
      assert.ok(!files.some((p) => p.startsWith(dir)), `${dir} is not published`);
    }
    for (const p of [...Object.keys(pages), 'robots.txt', 'sitemap.xml', 'llms.txt', 'demo/index.html', 'assets/site.css', 'assets/og.jpg']) {
      assert.ok(files.includes(p), `published site is missing ${p}`);
    }
  } finally {
    cleanup(dest);
  }
});

test('UX-22: a Pages workflow deploys the publish artifact once Pages is switched to Actions', () => {
  const wf = read('.github/workflows/pages.yml');
  assert.match(wf, /node site\/publish\.mjs --out /, 'the artifact comes from the publish step');
  assert.match(wf, /actions\/upload-pages-artifact@/);
  assert.match(wf, /actions\/deploy-pages@/);
  assert.match(wf, /build_type/, 'stays inert while Pages still serves main:\/docs');
  assert.match(wf, /^permissions: \{\}/m, 'least privilege at the top level');
});

// T10.3 verifier: release.yml's site job pushes the stamped docs/ with GITHUB_TOKEN and "[skip ci]",
// which starts no push workflow. Without another trigger, a release would never reach the live site
// once Pages deploys from Actions.
test('UX-22: a successful release redeploys the site, since its docs/ push starts no workflow', () => {
  const wf = read('.github/workflows/pages.yml');
  const rel = read('.github/workflows/release.yml');
  const relName = rel.match(/^name:\s*(\S+)/m)[1];
  assert.match(wf, new RegExp(`workflow_run:\\s*\\n\\s*workflows:\\s*\\[${relName}\\]\\s*\\n\\s*types:\\s*\\[completed\\]`), 'pages.yml runs when the release workflow completes');
  assert.match(wf, /github\.event\.workflow_run\.conclusion == 'success'/, 'only a successful release deploys');
  assert.match(rel, /\[skip ci\]/, 'if the site job stops skipping CI, revisit this trigger');
});

// ---- UX-28: modern image formats, intrinsic dimensions, no unused megabytes ----------------------

const imgTags = (html) => [...html.matchAll(/<img\b[^>]*>/g)].map((m) => m[0]);
const srcsetFiles = (tag) => (attr(tag, 'srcset') || '').split(',').map((s) => s.trim().split(/\s+/)[0]).filter(Boolean);

test('UX-28: every image is WebP or SVG and declares its intrinsic width and height', () => {
  let seen = 0;
  for (const [f, html] of Object.entries(pages)) {
    for (const tag of imgTags(html)) {
      seen++;
      const src = attr(tag, 'src');
      assert.match(src, /^assets\/[\w.-]+\.(webp|svg)$/, `${f}: ${src} is not a modern format`);
      for (const file of [src, ...srcsetFiles(tag)]) assert.ok(existsSync(join(OUT, file)), `${f}: ${file} was not deployed`);
      const { width, height } = imageSize(readFileSync(join(OUT, src)));
      assert.equal(attr(tag, 'width'), String(width), `${f}: ${src} width`);
      assert.equal(attr(tag, 'height'), String(height), `${f}: ${src} height`);
    }
  }
  assert.ok(seen >= 7, `expected the site's screenshots, saw ${seen}`);
});

test('UX-28: the product page images weigh under 400 KB even at their largest candidate', () => {
  let bytes = 0;
  for (const tag of imgTags(pages['product.html'])) {
    const files = [attr(tag, 'src'), ...srcsetFiles(tag)];
    bytes += Math.max(...files.map((p) => statSync(join(OUT, p)).size));
  }
  assert.ok(bytes > 0 && bytes < 400 * 1024, `product page images are ${Math.round(bytes / 1024)} KB`);
});

test('UX-28: only referenced assets deploy, and a stale asset is pruned on the next build', () => {
  const assets = readdirSync(join(OUT, 'assets'));
  for (const unused of ['banner.png', 'axios-blast-radius.png', 'social-preview.jpg', 'axios-graph.png']) {
    assert.ok(!assets.includes(unused), `${unused} deploys but no page references it`);
  }
  writeFileSync(join(OUT, 'assets', 'stale-leftover.png'), 'x');
  const r = runNode(BUILD, ['--out', OUT]);
  assert.equal(r.status, 0, r.stderr);
  assert.ok(!existsSync(join(OUT, 'assets', 'stale-leftover.png')), 'the build prunes assets it no longer produces');
});

test('UX-28: the display font ships as WOFF2', () => {
  const css = readFileSync(join(OUT, 'assets', 'site.css'), 'utf8');
  for (const m of css.matchAll(/url\("([^"]+)"\)/g)) assert.match(m[1], /\.woff2$/, `${m[1]} is not WOFF2`);
});

test('UX-28: the site WebP screenshots were made from the committed PNGs', () => {
  const manifest = JSON.parse(read('site', 'assets', 'screens.json'));
  assert.ok(Object.keys(manifest).length >= 4, 'manifest lists the screenshots');
  for (const [png, entry] of Object.entries(manifest)) {
    const sha = createHash('sha256').update(readFileSync(join(PLUGIN_ROOT, 'assets', 'screens', png))).digest('hex');
    assert.equal(sha, entry.sha256, `assets/screens/${png} changed since its WebP was made — run node site/make-screens.mjs`);
    for (const out of entry.outputs) assert.ok(existsSync(join(PLUGIN_ROOT, 'site', 'assets', out)), `missing site/assets/${out}`);
  }
});

// ---- UX-29: og:image dimensions -----------------------------------------------------------------

test('imageSize reads PNG, JPEG and WebP headers', () => {
  assert.deepEqual(imageSize(readFileSync(join(PLUGIN_ROOT, 'assets', 'screens', 'axios-graph.png'))), { width: 2578, height: 1662 });
  assert.deepEqual(imageSize(readFileSync(join(PLUGIN_ROOT, 'assets', 'brand', 'social-preview.jpg'))), { width: 1774, height: 887 });
  assert.deepEqual(imageSize(readFileSync(join(PLUGIN_ROOT, 'site', 'assets', 'axios-graph-800.webp'))), { width: 800, height: 516 });
  assert.throws(() => imageSize(Buffer.from('not an image')), /unsupported image/);
});

test('UX-29: og:image width and height equal the shipped file', () => {
  const { width, height } = imageSize(readFileSync(join(OUT, 'assets', 'og.jpg')));
  for (const [f, html] of Object.entries(pages)) {
    assert.match(html, new RegExp(`<meta property="og:image:width" content="${width}">`), `${f} og:image:width`);
    assert.match(html, new RegExp(`<meta property="og:image:height" content="${height}">`), `${f} og:image:height`);
  }
  const demo = read('docs', 'demo', 'index.html');
  assert.match(demo, new RegExp(`<meta property="og:image:width" content="${width}">`), 'demo og:image:width');
  assert.match(demo, new RegExp(`<meta property="og:image:height" content="${height}">`), 'demo og:image:height');
});

// ---- UX-33: the changelog fits a phone and stays usable ------------------------------------------

test('UX-33: the changelog shows the three newest releases open and collapses the rest', () => {
  const html = pages['changelog.html'];
  const body = html.slice(html.indexOf('<div class="prose changelog">'));
  const open = body.slice(0, body.indexOf('<details'));
  assert.equal((open.match(/<h2 class="cl-ver">/g) || []).length, 3, 'three releases render expanded');
  const collapsed = [...body.matchAll(/<details class="cl-old"><summary><h2 class="cl-ver">\[\d[^<]*<\/h2><\/summary>/g)];
  const total = (body.match(/<h2 class="cl-ver">/g) || []).length;
  assert.ok(total > 3, 'there is older history to collapse');
  assert.equal(collapsed.length, total - 3, 'every older release is a collapsed <details>');
  assert.equal((body.match(/<details/g) || []).length, (body.match(/<\/details>/g) || []).length, 'balanced <details>');
});

test('UX-33: a wrapped changelog bullet or paragraph renders as one element, not split in two', () => {
  const html = pages['changelog.html'];
  // A bullet whose source wraps onto an indented line, with no markup on either line.
  const md = read('CHANGELOG.md').split('\n');
  const at = md.findIndex((l, i) => /^- [^`*[\]{}<>&]+$/.test(l) && /^ {2}[^-\s][^`*[\]{}<>&]*$/.test(md[i + 1] || ''));
  assert.ok(at > 0, 'CHANGELOG.md has a plain wrapped bullet to check');
  const joined = `${md[at].slice(2)} ${md[at + 1].trim()}`;
  assert.ok(html.includes(`<li>${joined}`), `the bullet at CHANGELOG.md:${at + 1} renders split: expected "<li>${joined.slice(0, 60)}…"`);
  // A wrapped paragraph in the archive (0.6.0's summary).
  assert.ok(html.includes("<p>The agent-efficiency release: outputs that can't corrupt, answers that fit a context window, and"), 'a wrapped paragraph renders as one <p>');
});

test('UX-33: inline code in the changelog wraps instead of widening the page', () => {
  const css = read('site', 'styles.css');
  assert.match(css, /\.changelog code\s*\{[^}]*overflow-wrap:\s*anywhere/, 'long identifiers break inside the column');
});
