#!/usr/bin/env node
/**
 * UX-28: make the site's WebP screenshots from the committed PNGs in assets/screens.
 *
 * The PNGs stay the README's images and the capture record (capture-receipt.json). The site
 * serves these WebP copies at 800 and 1600 px wide instead: about 230 KB for the product page's
 * four screenshots, against 1.5 MB of PNG. site/assets/screens.json records each source PNG's
 * sha256, and tests/site-a11y-weight.test.mjs fails when a PNG is re-shot without re-running this.
 *
 * Needs `cwebp` (libwebp) on PATH. This is a maintainer tool, run by hand after a re-shoot; the
 * site build only copies its committed output, so the build itself stays dependency-free.
 * Run:  node site/make-screens.mjs
 */
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const SITE = dirname(fileURLToPath(import.meta.url));
const SCREENS = join(SITE, '..', 'assets', 'screens');
const OUT = join(SITE, 'assets');
const SOURCES = ['axios-findings.png', 'axios-graph.png', 'axios-matrix.png', 'axios-treemap.png'];
const WIDTHS = [800, 1600];

const manifest = {};
for (const png of SOURCES) {
  const src = join(SCREENS, png);
  const outputs = [];
  for (const w of WIDTHS) {
    const name = png.replace(/\.png$/, `-${w}.webp`);
    const r = spawnSync('cwebp', ['-quiet', '-q', '80', '-m', '6', '-metadata', 'none', '-resize', String(w), '0', src, '-o', join(OUT, name)], { encoding: 'utf8' });
    if (r.error || r.status !== 0) throw new Error(`cwebp failed for ${png} at ${w}px: ${r.error?.message || r.stderr}`);
    outputs.push(name);
  }
  manifest[png] = { sha256: createHash('sha256').update(readFileSync(src)).digest('hex'), outputs };
}
writeFileSync(join(OUT, 'screens.json'), `${JSON.stringify(manifest, null, 2)}\n`);
process.stdout.write(`made ${SOURCES.length * WIDTHS.length} WebP screenshots in ${OUT}\n`);
