// LNG-F2: the provenance table's digests are machine-checked. PROVENANCE.md records
// source/version/ABI/sha256 for every vendored grammar; this test recomputes each file's
// sha256 against the table, both ways — a grammar with no table row and a table row with no
// grammar both fail. Determinism tests prove same-input-same-output; THIS proves the grammar
// is the one the table claims.
//
// ENG-29 (T5.5): a swapped grammar committed with an updated digest row used to pass. The
// table now has to agree with the loader's own pins (GRAMMAR_PINS, which the engine verifies at
// load), each row's source must be one of the two trusted upstreams in its exact form, and each
// grammar's ABI (and, for ABI-15 grammars, its embedded language name) is read from the wasm
// itself. With CODEWEB_NETWORK_TESTS=1 the last test re-fetches every upstream artifact and
// compares digests (the scheduled grammar-upstream workflow sets it).
//
// The grammars ship brotli-compressed (`tree-sitter-<lang>.wasm.br`, T5.5 / PRD-24). Every digest
// is of the DECOMPRESSED bytes, which are the upstream artifact byte for byte.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { brotliDecompressSync, gunzipSync } from 'node:zlib';
import { join } from 'node:path';
import { PLUGIN_ROOT } from './helpers.mjs';
import { GRAMMAR_PINS } from '../scripts/lib/ts-engine.mjs';

const DIR = join(PLUGIN_ROOT, 'scripts', 'grammars');
const TABLE = readFileSync(join(DIR, 'PROVENANCE.md'), 'utf8');
const sha256 = (buf) => createHash('sha256').update(buf).digest('hex');
const wasmBytes = (file) => brotliDecompressSync(readFileSync(join(DIR, `${file}.br`)));

// | `file` | Language | Source | Version | ABI | `sha256` |
const rows = [...TABLE.matchAll(/^\|\s*`([a-z0-9-]+\.wasm)`\s*\|[^|]*\|([^|]*)\|\s*([^|]*?)\s*\|\s*(\d+)\s*\|\s*`([0-9a-f]{64})`\s*\|/gm)]
  .map((m) => ({ file: m[1], source: m[2].trim(), version: m[3], abi: Number(m[4]), sha256: m[5] }));
const recorded = new Map(rows.map((r) => [r.file, r.sha256]));

test('every vendored grammar matches its recorded sha256', () => {
  const files = readdirSync(DIR).filter((f) => f.endsWith('.wasm.br')).map((f) => f.slice(0, -3));
  // The floor rises with the set (8 -> 10: C++ and C, charter amendment A2). It is what forces the
  // NEW grammars through the loop below — a scan that silently found fewer files would otherwise
  // "pass" by hashing nothing.
  assert.ok(files.length >= 10, `expected the vendored grammar set, found ${files.length}`);
  for (const f of files) {
    const want = recorded.get(f);
    assert.ok(want, `${f} has no sha256 row in PROVENANCE.md — record its provenance before vendoring`);
    assert.equal(sha256(wasmBytes(f)), want, `${f} does not match its recorded digest — the vendored bytes changed without a provenance update`);
  }
  assert.deepEqual(readdirSync(DIR).filter((f) => f.endsWith('.wasm')), [], 'grammars are vendored compressed only (.wasm.br)');
});

test('every recorded digest has its grammar on disk (no phantom rows)', () => {
  const files = new Set(readdirSync(DIR).filter((f) => f.endsWith('.wasm.br')).map((f) => f.slice(0, -3)));
  for (const f of recorded.keys()) {
    assert.ok(files.has(f), `PROVENANCE.md records ${f}, which is not vendored`);
  }
});

test('the runtime version the table pins is the one package.json declares', () => {
  const pkg = JSON.parse(readFileSync(join(PLUGIN_ROOT, 'package.json'), 'utf8'));
  const runtime = (TABLE.match(/`web-tree-sitter@([\d.]+)`/) || [])[1];
  assert.ok(runtime, 'PROVENANCE.md names the pinned runtime');
  assert.equal(pkg.optionalDependencies['web-tree-sitter'], runtime,
    'the ABI window is defined by this pair — bump both together');
});

test('ENG-29: the table and the loader pins are the same record', () => {
  // The loader refuses a grammar whose digest is not its pin, so a table row edited alone (or a
  // pin edited alone) is a provenance claim the runtime does not enforce.
  const fromPins = Object.values(GRAMMAR_PINS).map((p) => ({ file: p.file, source: p.source, version: p.version, abi: p.abi, sha256: p.sha256 }))
    .sort((a, b) => a.file.localeCompare(b.file));
  const fromTable = rows.map((r) => ({ ...r, source: r.source.match(/\((https:[^)]+)\)/)?.[1] || r.source.replace(/`/g, '') }))
    .sort((a, b) => a.file.localeCompare(b.file));
  assert.deepEqual(fromTable, fromPins);
});

test('ENG-29: every row names a trusted upstream in its exact form', () => {
  // CHARTER non-goal 8 (amended A2): `@vscode/tree-sitter-wasm` at one pinned version, or the
  // grammar's own tree-sitter org release asset, cited by a URL whose repo, tag and file name
  // agree with the row.
  const vscodeVersions = new Set();
  for (const p of Object.values(GRAMMAR_PINS)) {
    if (p.source === '@vscode/tree-sitter-wasm') { vscodeVersions.add(p.version); continue; }
    const m = p.source.match(/^https:\/\/github\.com\/tree-sitter\/(tree-sitter-[a-z-]+)\/releases\/download\/(v[\d.]+)\/([a-z0-9-]+\.wasm)$/);
    assert.ok(m, `${p.file}: source ${p.source} is neither @vscode/tree-sitter-wasm nor a tree-sitter org release asset`);
    assert.equal(m[3], p.file, `${p.file}: the release asset name must be the vendored file name`);
    assert.equal(`${m[1]}.wasm`, p.file, `${p.file}: the release must come from the grammar's own repository`);
    assert.equal(m[2], p.version, `${p.file}: the URL tag must be the recorded version`);
  }
  assert.equal(vscodeVersions.size, 1, 'every @vscode/tree-sitter-wasm grammar comes from one pinned release');
});

const runtimePresent = existsSync(join(PLUGIN_ROOT, 'node_modules', 'web-tree-sitter'));
test('ENG-29: each grammar\'s ABI (and embedded name, where ABI 15 carries one) is what the table claims', { skip: runtimePresent ? false : 'web-tree-sitter not installed' }, async () => {
  const { Parser, Language } = await import('web-tree-sitter');
  await Parser.init();
  const wrong = [];
  for (const [key, p] of Object.entries(GRAMMAR_PINS)) {
    const lang = await Language.load(wasmBytes(p.file));
    if (lang.abiVersion !== p.abi) wrong.push(`${p.file}: ABI ${lang.abiVersion}, table says ${p.abi}`);
    if (lang.name != null && lang.name !== (p.langName || key)) wrong.push(`${p.file}: embedded language name ${lang.name}, expected ${p.langName || key}`);
  }
  assert.deepEqual(wrong, []);
});

// Minimal ustar reader: the npm tarball for @vscode/tree-sitter-wasm is a gzipped tar.
function untar(buf) {
  const out = new Map();
  for (let off = 0; off + 512 <= buf.length;) {
    const name = buf.toString('utf8', off, off + 100).replace(/\0.*$/s, '');
    if (!name) break;
    const size = parseInt(buf.toString('utf8', off + 124, off + 136).replace(/\0.*$/s, '').trim() || '0', 8);
    out.set(name, buf.subarray(off + 512, off + 512 + size));
    off += 512 + Math.ceil(size / 512) * 512;
  }
  return out;
}

test('ENG-29: every grammar is byte-identical to its upstream artifact (network)', { skip: process.env.CODEWEB_NETWORK_TESTS === '1' ? false : 'set CODEWEB_NETWORK_TESTS=1 (scheduled grammar-upstream workflow)' }, async () => {
  const get = async (url) => { const r = await fetch(url); assert.ok(r.ok, `${url}: HTTP ${r.status}`); return Buffer.from(await r.arrayBuffer()); };
  const pins = Object.values(GRAMMAR_PINS);
  const vscode = pins.filter((p) => p.source === '@vscode/tree-sitter-wasm');
  if (vscode.length) {
    const v = vscode[0].version;
    const meta = JSON.parse(await get(`https://registry.npmjs.org/@vscode/tree-sitter-wasm/${v}`));
    const tgz = await get(meta.dist.tarball);
    assert.equal(createHash('sha512').update(tgz).digest('base64'), meta.dist.integrity.replace(/^sha512-/, ''), 'registry tarball matches its published integrity');
    const entries = untar(gunzipSync(tgz));
    for (const p of vscode) {
      const hit = [...entries].find(([n]) => n.endsWith(`/${p.file}`));
      assert.ok(hit, `${p.file} is not in @vscode/tree-sitter-wasm@${v}`);
      assert.equal(sha256(hit[1]), p.sha256, `${p.file} differs from @vscode/tree-sitter-wasm@${v}`);
    }
  }
  for (const p of pins.filter((x) => x.source.startsWith('https://'))) {
    assert.equal(sha256(await get(p.source)), p.sha256, `${p.file} differs from ${p.source}`);
  }
});
