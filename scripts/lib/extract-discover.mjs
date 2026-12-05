// Extractor stage 1, DISCOVER (ENG-26): what to map. The target's role overrides, the source file
// enumeration, and the package-boundary lookup. Moved verbatim from runExtract; every filesystem
// call goes through the `fs` the orchestrator hands in (the native module, or an evidence
// snapshot's immutable input adapter), never node:fs directly.

import { execFileSync } from 'node:child_process';
import { relative, join } from 'node:path';
import { roleOf, compileRoleOverrides } from './graph-ops.mjs'; // F4/v7: code-role (shared, one truth)
import { SRC_RE, EXTRACTION_SKIP } from './common.mjs'; // discovery scope shared with hooks

export const EXTRACTION_MANIFESTS = Object.freeze(['package.json', 'Cargo.toml', 'go.mod', 'pyproject.toml', 'pom.xml', 'build.gradle', 'build.gradle.kts', 'Gemfile', 'composer.json', 'Package.swift']);

// Guard-path exits are ExtractError throws with byte-identical message text — main() prints+exits.
export class ExtractError extends Error {
  constructor(code, message) { super(message); this.name = 'ExtractError'; this.code = code; }
}

// Optional accelerators may reject our flags (Apple ctags is not Universal
// Ctags). Capture their diagnostics while falling back; extractor failures still
// throw ExtractError and are reported by the CLI or mapped advisory hook.
export function tryExec(cmd, args) { try { return execFileSync(cmd, args, { encoding: 'utf8', maxBuffer: 1 << 28, stdio: ['pipe', 'pipe', 'pipe'] }); } catch { return null; } }
export function toolExists(cmd) { return tryExec(cmd, ['--version']) != null; }

/**
 * Spec E: role overrides from the TARGET's own codeweb.rules.json (`roles: [{glob, role}]`) —
 * applied after path heuristics, first match wins, invalid config is a hard exit 2 (never a
 * silent skip). Absent file / absent section -> byte-identical behavior to before.
 * Returns roleFor(rel).
 */
export function loadRoleFor(root, { readFileSync, existsSync }) {
  let roleOverride = () => null;
  const rulesPath = join(root, 'codeweb.rules.json');
  if (existsSync(rulesPath)) {
    // FORMS F6: the envelope gets the same care as the values — the parse error names the FILE
    // (it used to surface as a bare "Unexpected end of JSON input"), and a misspelled top-level
    // key warns instead of silently un-applying every role override.
    let doc;
    try { doc = JSON.parse(readFileSync(rulesPath, 'utf8')); }
    catch (e) { throw new ExtractError(2, `[extract] invalid JSON in ${rulesPath}: ${e.message}`); }
    for (const k of Object.keys(doc)) {
      if (k !== 'roles' && k !== 'rules') console.error(`[extract] warning: unknown top-level key "${k}" in ${rulesPath} (valid: roles, rules) — ignored`);
    }
    try { roleOverride = compileRoleOverrides(doc.roles); }
    catch (e) { throw new ExtractError(2, `[extract] invalid roles in ${rulesPath}: ${e.message}`); }
  }
  return (rel) => roleOverride(rel) || roleOf(rel);
}

// ---- enumerate source files ----
// JSON config tier: .json files are enumerated from the SAME walk but kept OUT of the scanned
// source list — they are never read or parsed. Their rel paths join relSet (so JS/TS imports of
// `./config.json` resolve) and fileSig (so a json add/delete invalidates cached binds); a node
// exists only for a json file something actually imports (created on demand with the barrels).
const JSON_RE = /\.json$/;
export function listFiles(root, input, { readdirSync, statSync }) {
  const SKIP = EXTRACTION_SKIP;
  const viaRg = input ? null : tryExec('rg', ['--files', root]);
  let files;
  if (viaRg != null) {
    files = viaRg.split(/\r?\n/).filter(Boolean);
  } else {
    files = [];
    const walk = (d) => { for (const e of readdirSync(d, { withFileTypes: true })) { const p = join(d, e.name); if (SKIP.test(input ? relative(root, p) : p)) continue; if (e.isDirectory()) walk(p); else files.push(p); } };
    // rg accepts a file root; preserve that behavior when discovery falls back.
    if (statSync(root).isFile()) files.push(root);
    else walk(root);
  }
  // Canonicalize enumeration order: `rg --files` (parallel walk) and readdir can return files in a
  // nondeterministic order, which leaks into node-array order AND cluster3's domain-assignment
  // tie-breaks — making the pipeline non-reproducible. Sorting pins a stable order without changing
  // the file set. (Surfaced + verified by the determinism study, H1.)
  const kept = files.filter((f) => !SKIP.test(input ? relative(root, f) : f));
  return { src: kept.filter((f) => SRC_RE.test(f)).sort(), json: kept.filter((f) => JSON_RE.test(f)).sort() };
}

// ---- package boundaries (workspace scoping) -------------------------------------------------
// The nearest manifest dir above a file ('' = target root). Bare-name call resolution never crosses
// a package boundary: in a monorepo, cross-package calls go through imports (which resolve
// precisely); a cross-package NAME COLLISION is exactly how `create-vite` template files ended up
// "calling" vite's normalizePath. Single-package repos (or trees with no manifests) all map to ''
// — behavior there is unchanged.
export function createPkgOf(root, { existsSync, readdirSync }) {
  const manifestMemo = new Map(); // dir -> boolean
  const hasManifest = (dir) => {
    if (!manifestMemo.has(dir)) {
      let found = EXTRACTION_MANIFESTS.some((m) => existsSync(join(root, dir, m)));
      // C# projects name their manifest <Project>.csproj — a fixed-name check can't see it
      if (!found) { try { found = readdirSync(join(root, dir)).some((f) => f.endsWith('.csproj') || f.endsWith('.sln')); } catch { /* unreadable dir */ } }
      manifestMemo.set(dir, found);
    }
    return manifestMemo.get(dir);
  };
  const pkgMemo = new Map(); // file's dir -> package dir
  return function pkgOf(relFile) {
    const dir0 = relFile.includes('/') ? relFile.slice(0, relFile.lastIndexOf('/')) : '';
    if (pkgMemo.has(dir0)) return pkgMemo.get(dir0);
    let dir = dir0, found = '';
    while (dir) {
      if (hasManifest(dir)) { found = dir; break; }
      const i = dir.lastIndexOf('/');
      dir = i === -1 ? '' : dir.slice(0, i);
    }
    pkgMemo.set(dir0, found);
    return found;
  };
}

/**
 * T3.1: the name a Rust package's own tests, examples and benches `use` it by — Cargo.toml's
 * `[lib] name`, else its `[package] name`, with `-` as `_` (Cargo's rule). null when the package
 * directory has no Cargo.toml or it names neither (a `[workspace]`-only root).
 */
export function cargoCrateName(toml) {
  let section = null;
  const names = {};
  for (const line of toml.split(/\r?\n/)) {
    const header = line.match(/^\s*\[([^\]]+)\]/);
    if (header) { section = header[1].trim(); continue; }
    const m = line.match(/^\s*name\s*=\s*["']([^"']+)["']/);
    if (m && (section === 'lib' || section === 'package') && !names[section]) names[section] = m[1];
  }
  const name = names.lib || names.package;
  return name ? name.replace(/-/g, '_') : null;
}
export function createCrateOf(root, { readFileSync }) {
  const memo = new Map(); // package dir -> crate name | null
  return function crateOf(pkgDir) {
    if (!memo.has(pkgDir)) {
      let name = null;
      try { name = cargoCrateName(readFileSync(join(root, pkgDir, 'Cargo.toml'), 'utf8')); } catch { /* no Cargo.toml here */ }
      memo.set(pkgDir, name);
    }
    return memo.get(pkgDir);
  };
}
