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
//   callFamily    languages whose code can call each other's definitions by bare name: the
//                 cross-file fallback never leaves it (ENG-03). Defaults to `family`; Java and
//                 Kotlin share 'jvm'
//   bareScope     what makes another file's definition visible to a bare name (T3.1, ENG-31):
//                 'module'    only an import naming it, a star/glob import of its file, or (Rust) a
//                             `use`/path that names it — JS/TS, Python, Rust
//                 'package'   the same directory (a Go package is a directory)
//                 'namespace' the same directory, or a single-type/wildcard/static import whose
//                             package path is the target's directory — Java, Kotlin
//                 'global'    any file of the caller's package — C/C++ (headers), Ruby, PHP, Swift,
//                             and C# (its namespaces are not recoverable from paths; assembly scope)
//   implicitReceiver  a bare call inside a method may reach another method of the SAME owner in
//                 another file (implicit this/self: a C++ class split across header and .cpp, a C#
//                 partial class, a reopened Ruby class). Any other owner-qualified method is never
//                 reached by a bare call in any language (a method needs a receiver; the dispatch
//                 tier owns that evidence, #14)
//   typedDispatch the dispatch tier resolves typed receivers (`x.m()` through a declared type);
//                 the banner lists these languages. Ruby has no static types and C no receivers
//   testSuffixNaming  a file named `FooTest.<ext>` / `FooTests.<ext>` / `FooSpec.<ext>` is a test
//                 (the JVM/.NET/PHP/Swift convention; graph-ops isTestFile)
//   jsxExts       the extensions whose capitalized declarations may be JSX components (deadcode)
//   dispatchKey   the tree-sitter dispatch-tier key (probeAst / loadLangEngine), or null. It is
//                 also the grammar's key in GRAMMAR_PINS (lib/ts-engine.mjs), which owns the
//                 vendored file name, source and digest (T5.5)
//
// JS/TS's tree-sitter tier is not a dispatch-tier row: it is the separate `ts` engine
// (probeAst().ts, tree-sitter-typescript.wasm), keyed by family === 'js'.

const row = (r) => Object.freeze({
  hashComment: false, indentExtents: false, nestedDefsEscape: false, implicitReceiver: false, bareScope: 'global',
  typedDispatch: false, testSuffixNaming: false, jsxExts: [],
  dispatchKey: null, callFamily: r.family, ...r, exts: Object.freeze(r.exts), jsxExts: Object.freeze(r.jsxExts || []),
});

export const LANGS = Object.freeze([
  row({ id: 'javascript', exts: ['js', 'mjs', 'cjs', 'jsx'], family: 'js', mask: 'js', bareScope: 'module', jsxExts: ['jsx'] }),
  row({ id: 'typescript', exts: ['ts', 'tsx', 'mts', 'cts'], family: 'js', mask: 'js', bareScope: 'module', jsxExts: ['tsx'] }),
  row({ id: 'python', exts: ['py'], family: 'python', mask: 'py', indentExtents: true, bareScope: 'module', typedDispatch: true, dispatchKey: 'python' }),
  // Go and Rust have no mask yet (ENG-08: comments and strings are scanned for calls).
  row({ id: 'rust', exts: ['rs'], family: 'rust', mask: null, bareScope: 'module', typedDispatch: true, dispatchKey: 'rust' }),
  row({ id: 'go', exts: ['go'], family: 'go', mask: null, bareScope: 'package', typedDispatch: true, dispatchKey: 'go' }),
  row({ id: 'java', exts: ['java'], family: 'java', callFamily: 'jvm', mask: 'js', bareScope: 'namespace', implicitReceiver: true, typedDispatch: true, testSuffixNaming: true, dispatchKey: 'java' }),
  row({ id: 'csharp', exts: ['cs'], family: 'csharp', mask: 'js', implicitReceiver: true, typedDispatch: true, testSuffixNaming: true, dispatchKey: 'csharp' }),
  row({ id: 'ruby', exts: ['rb'], family: 'ruby', mask: 'rb', indentExtents: true, nestedDefsEscape: true, implicitReceiver: true, dispatchKey: 'ruby' }),
  row({ id: 'php', exts: ['php'], family: 'php', mask: 'js', hashComment: true, nestedDefsEscape: true, typedDispatch: true, testSuffixNaming: true, dispatchKey: 'php' }),
  row({ id: 'kotlin', exts: ['kt', 'kts'], family: 'kotlin', callFamily: 'jvm', mask: 'js', bareScope: 'namespace', implicitReceiver: true, testSuffixNaming: true }),
  row({ id: 'swift', exts: ['swift'], family: 'swift', mask: 'js', implicitReceiver: true, testSuffixNaming: true }),
  // `.h` is C's: it is BOTH languages' header extension, and extension is the only evidence a
  // static reader has, so it goes to the language it unambiguously names.
  row({ id: 'c', exts: ['c', 'h'], family: 'c', mask: 'js', implicitReceiver: true, dispatchKey: 'c' }),
  row({ id: 'cpp', exts: ['cpp', 'cc', 'cxx', 'hpp', 'hh', 'hxx'], family: 'c', mask: 'js', implicitReceiver: true, typedDispatch: true, dispatchKey: 'cpp' }),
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

/** Dispatch keys of the languages whose tier resolves typed receivers, in table order (the banner list). */
export const TYPED_DISPATCH_KEYS = Object.freeze(LANGS.filter((l) => l.typedDispatch).map((l) => l.dispatchKey));

/** Extensions where `FooTest.<ext>` naming marks a test file (isTestFile). */
export const TEST_SUFFIX_EXTS = Object.freeze(LANGS.filter((l) => l.testSuffixNaming).flatMap((l) => l.exts));

/** Extensions whose capitalized declarations may be JSX components (deadcode review tier). */
export const JSX_EXTS = Object.freeze(LANGS.flatMap((l) => l.jsxExts));

/** The tree-sitter dispatch-tier keys. Each names its grammar in GRAMMAR_PINS (lib/ts-engine.mjs). */
export const DISPATCH_KEYS = Object.freeze(LANGS.filter((l) => l.dispatchKey).map((l) => l.dispatchKey));

/** Language of a repo-relative file path (extension-keyed; the meta.languages vocabulary). */
export const langOf = (f) => langOfPath(f)?.id ?? (f.endsWith('.json') ? 'json' : 'javascript');
