// codeweb language table (ENG-26) — the ONE place that maps a file extension to its language and
// to every per-language decision the engine makes from the extension alone. Before this table the
// same dispatch was restated per site (SRC_RE, langOf, the extractor's isJsTs/isBraceLang/langKey,
// the scan-line and edge mask pickers, maskAligned, static-usages, edge-derive, import-resolve,
// codemod), and the copies had drifted. Every site now asks this table.
//
// Pure: no imports, no IO. Row order is load-bearing: SRC_EXTS (and so SRC_RE.source and the
// extractor's "looked for:" list) is the rows' extensions in order.
//
// Descriptor fields:
//   id            meta.languages vocabulary (langOf) and the scanSymbols rule-set key
//   exts          extensions without the dot; matched case-sensitively against the path suffix
//   family        shared rule set: 'js' (JS + TS), 'c' (C + C++), otherwise the id
//   mask          comment/string mask the scan-line extents and the edge scan read
//                 ('js' = maskJs, 'py' = maskPy, 'rb' = maskRuby, null = raw text)
//   hashComment   maskJs also blanks `#` line comments (PHP, finding #13)
//   indentExtents bodies end by dedent (Python) / at the matching `end` indent (Ruby), not braces
//   nestedDefsEscape   a def nested in a function body is NOT closure-local (a PHP nested function
//                      becomes global when the outer runs; a Ruby nested def lands on the class)
//   bareNameSkipsForeignMethods  a bare call never reaches another file's owner-qualified method
//                      (a method needs a receiver; the dispatch tier owns that evidence, #14)
//   dispatchKey   the tree-sitter dispatch-tier key (probeAst / loadLangEngine), or null
//   grammar       that tier's vendored grammar file under scripts/grammars/, or null
//
// JS/TS's tree-sitter tier is not a dispatch-tier row: it is the separate `ts` engine
// (probeAst().ts, tree-sitter-typescript.wasm), keyed by family === 'js'.

const row = (r) => Object.freeze({
  hashComment: false, indentExtents: false, nestedDefsEscape: false, bareNameSkipsForeignMethods: false,
  dispatchKey: null, grammar: null, ...r, exts: Object.freeze(r.exts),
});

export const LANGS = Object.freeze([
  row({ id: 'javascript', exts: ['js', 'mjs', 'cjs', 'jsx'], family: 'js', mask: 'js' }),
  row({ id: 'typescript', exts: ['ts', 'tsx', 'mts', 'cts'], family: 'js', mask: 'js' }),
  row({ id: 'python', exts: ['py'], family: 'python', mask: 'py', indentExtents: true, dispatchKey: 'python', grammar: 'tree-sitter-python.wasm' }),
  // Go and Rust have no mask yet (ENG-08: comments and strings are scanned for calls).
  row({ id: 'rust', exts: ['rs'], family: 'rust', mask: null, dispatchKey: 'rust', grammar: 'tree-sitter-rust.wasm' }),
  row({ id: 'go', exts: ['go'], family: 'go', mask: null, dispatchKey: 'go', grammar: 'tree-sitter-go.wasm' }),
  row({ id: 'java', exts: ['java'], family: 'java', mask: 'js', dispatchKey: 'java', grammar: 'tree-sitter-java.wasm' }),
  row({ id: 'csharp', exts: ['cs'], family: 'csharp', mask: 'js', dispatchKey: 'csharp', grammar: 'tree-sitter-c-sharp.wasm' }),
  row({ id: 'ruby', exts: ['rb'], family: 'ruby', mask: 'rb', indentExtents: true, nestedDefsEscape: true, bareNameSkipsForeignMethods: true, dispatchKey: 'ruby', grammar: 'tree-sitter-ruby.wasm' }),
  row({ id: 'php', exts: ['php'], family: 'php', mask: 'js', hashComment: true, nestedDefsEscape: true, bareNameSkipsForeignMethods: true, dispatchKey: 'php', grammar: 'tree-sitter-php.wasm' }),
  row({ id: 'kotlin', exts: ['kt', 'kts'], family: 'kotlin', mask: 'js' }),
  row({ id: 'swift', exts: ['swift'], family: 'swift', mask: 'js' }),
  // `.h` is C's: it is BOTH languages' header extension, and extension is the only evidence a
  // static reader has, so it goes to the language it unambiguously names.
  row({ id: 'c', exts: ['c', 'h'], family: 'c', mask: 'js', dispatchKey: 'c', grammar: 'tree-sitter-c.wasm' }),
  row({ id: 'cpp', exts: ['cpp', 'cc', 'cxx', 'hpp', 'hh', 'hxx'], family: 'c', mask: 'js', dispatchKey: 'cpp', grammar: 'tree-sitter-cpp.wasm' }),
]);

const BY_EXT = new Map(LANGS.flatMap((l) => l.exts.map((e) => [e, l])));

/** Every mappable source extension, in table order (SRC_RE is built from this). */
export const SRC_EXTS = Object.freeze(LANGS.flatMap((l) => l.exts));

/** `\.(a|b|…)$` over the given extensions — the regex form some public exports keep. */
export const extsRe = (exts) => new RegExp(`\\.(${exts.join('|')})$`);

/** Descriptor for a bare extension ('py', no dot), or null. */
export const langOfExt = (ext) => BY_EXT.get(ext) || null;

/**
 * Descriptor for a path, or null. Keyed on the text after the last '.', which matches exactly the
 * paths a `\.(ext)$` suffix test matches (extensions contain no '.').
 */
export function langOfPath(path) {
  const p = String(path);
  const i = p.lastIndexOf('.');
  return i === -1 ? null : langOfExt(p.slice(i + 1));
}

/** The family of a path ('js', 'c', or the language id), or null. */
export const familyOf = (path) => langOfPath(path)?.family ?? null;

/** True for JS and TS sources (all eight extensions, `.mts`/`.cts` included — finding #11). */
export const isJsTs = (path) => familyOf(path) === 'js';

/** The tree-sitter dispatch-tier languages whose grammar is vendored: [[dispatchKey, grammar]]. */
export const DISPATCH_GRAMMARS = Object.freeze(LANGS.filter((l) => l.dispatchKey).map((l) => [l.dispatchKey, l.grammar]));

/** Language of a repo-relative file path (extension-keyed; the meta.languages vocabulary). */
export const langOf = (f) => langOfPath(f)?.id ?? (f.endsWith('.json') ? 'json' : 'javascript');
