#!/usr/bin/env node
/**
 * UX-22: assemble the deployable website from docs/ into a separate directory.
 *
 * docs/ holds the generated site AND the project's working documents (ROADMAP.md, dated reviews,
 * specs/, decisions/, proposals/). GitHub Pages serving main:/docs published all of them, so
 * dated reviews and retired claims were indexable at live URLs. This step copies only what the
 * site build produces: the top-level pages, robots.txt, sitemap.xml, llms.txt, the IndexNow key,
 * assets/ and the demo. .github/workflows/pages.yml uploads the result as the Pages artifact.
 *
 * Run:  node site/publish.mjs --out <dir>   (the directory is emptied first)
 */
import { cpSync, mkdirSync, readdirSync, rmSync } from 'node:fs';
import { dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from '../scripts/lib/cli.mjs';

const DOCS = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'docs');
const { opts } = parseArgs(process.argv.slice(2), {
  usage: 'usage: publish.mjs --out <dir>',
  flags: { out: { type: 'string', default: null } },
});
if (!opts.out) throw new Error('publish.mjs: --out <dir> is required');
const OUT = resolve(opts.out);
// --out is emptied, so it must never be docs/ or a directory that contains it (the checkout).
if (`${DOCS}${sep}`.startsWith(`${OUT}${sep}`)) throw new Error(`publish.mjs: --out ${OUT} contains docs/; choose a separate directory`);

const PUBLIC_FILE = /\.(html|txt|xml)$/; // pages, robots.txt, llms.txt, the IndexNow key, sitemap.xml
const PUBLIC_DIRS = ['assets', 'demo'];

rmSync(OUT, { recursive: true, force: true });
mkdirSync(OUT, { recursive: true });
let files = 0;
for (const entry of readdirSync(DOCS, { withFileTypes: true })) {
  if (entry.isFile() && PUBLIC_FILE.test(entry.name)) { cpSync(join(DOCS, entry.name), join(OUT, entry.name)); files++; }
  else if (entry.isDirectory() && PUBLIC_DIRS.includes(entry.name)) { cpSync(join(DOCS, entry.name), join(OUT, entry.name), { recursive: true }); files++; }
}
process.stdout.write(`codeweb site: published ${files} top-level entries from ${DOCS} into ${OUT}\n`);
