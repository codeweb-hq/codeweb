# Vendored tree-sitter grammars

These `.wasm` grammar files are **vendored on purpose** (committed to the repo) so the optional
tree-sitter engine is offline-reproducible and **determinism is pinned to an exact grammar version** —
the same input always yields the same graph. Recorded in `meta.complexityEngine` and `meta.astEngine` when the tree-sitter engine runs. Each file is stored brotli-compressed as `<file>.br` (see below).

| File | Language | Source package | Version | ABI | sha256 |
|------|----------|----------------|---------|-----|--------|
| `tree-sitter-typescript.wasm` | TypeScript / TSX-free TS | `@vscode/tree-sitter-wasm` | 0.3.1 | 14 | `778025db5a8be0e70f8ccc3671e486dfeddd048c25d9e8a70c26de2e1bf6f97d` |
| `tree-sitter-java.wasm` | Java (dispatch tier) | `@vscode/tree-sitter-wasm` | 0.3.1 | 14 | `4fdeac4ca6ca089f06c6f7e562abcac1733cd465728cc7031ebb73c2019122c4` |
| `tree-sitter-c-sharp.wasm` | C# (dispatch tier) | `@vscode/tree-sitter-wasm` | 0.3.1 | 15 | `d12d85996c25957b4c1b71e26db2d7cc8a294997b60642e9c2a3b031b2c66dd3` |
| `tree-sitter-python.wasm` | Python (dispatch tier, Spec F) | `@vscode/tree-sitter-wasm` | 0.3.1 | 15 | `16108b50df4ee9a30168794252ab55e7c93bfc5765d7fa0aa3e335752c515f47` |
| `tree-sitter-go.wasm` | Go (dispatch tier, Spec F) | `@vscode/tree-sitter-wasm` | 0.3.1 | 15 | `9504573f352b20be7f2f1911754d710622aedc15afff16d5ed8fb5645681aee7` |
| `tree-sitter-rust.wasm` | Rust (dispatch tier, Spec F) | `@vscode/tree-sitter-wasm` | 0.3.1 | 15 | `0dac14947cb04d94466e3df659f80a4e264c216a60b3eda175eae4cf12ed7a8d` |
| `tree-sitter-ruby.wasm` | Ruby (dispatch tier, IMPROVEMENTS.md #14) | `@vscode/tree-sitter-wasm` | 0.3.1 | 14 | `09a96427d7c72f0613ed470cd9812223fc4a91d6a9c025c0235cc6bd59ff96f4` |
| `tree-sitter-php.wasm` | PHP (dispatch tier, IMPROVEMENTS.md #14) | `@vscode/tree-sitter-wasm` | 0.3.1 | 15 | `d4df6a6ff08c87c3ec4f9cbb785fe09998a0cb570e03f57d7b19b3acfb146aa7` |
| `tree-sitter-cpp.wasm` | C++ (dispatch tier, charter amendment A2) | `@vscode/tree-sitter-wasm` | 0.3.1 | 14 | `77a65bd42f43c2dcd69af40c12a6c32d6ed81d360c025e9feb28911f8339fd69` |
| `tree-sitter-c.wasm` | C (dispatch tier, charter amendment A2) | [tree-sitter org release](https://github.com/tree-sitter/tree-sitter-c/releases/download/v0.24.2/tree-sitter-c.wasm) | v0.24.2 | 15 | `83e8d7902b9d7f8c7c5cd4bd9acb5c7eb5faf42c09f85546b183964d3b5f48f9` |

The digests are load-bearing, not decorative: `tests/grammar-provenance.test.mjs` recomputes each
file's sha256 against this table, so a swapped or tampered grammar fails the gate — "pinned and
verified" is machine-checked, never a claim on faith (LNG-F2; the determinism suite proves
same-input-same-output, which says nothing about grammar identity).

### How the pins are enforced (T5.5: SEC-22, ENG-29, PRD-24)

- **Stored compressed.** Each grammar is vendored as `<file>.br`, the upstream wasm compressed
  with brotli (quality 11). That takes the ten grammars from 17.9 MB to 0.9 MB in the repository,
  the npm tarball and the plugin bundle. The `sha256` column is the digest of the *decompressed*
  bytes, which are the upstream artifact byte for byte. Node ships brotli in `node:zlib`, so this
  adds no dependency.
- **Verified at load.** `scripts/lib/ts-engine.mjs` keeps the same table as `GRAMMAR_PINS`. Before
  `web-tree-sitter` sees a grammar, `readGrammar()` decompresses it and compares its sha256 with the
  pin, then checks the loaded language's ABI. A mismatch is refused: codeweb prints one line on
  stderr (`[codeweb] <lang> grammar unavailable, using the regex tier: ...`), that language falls
  back to the regex tier, and the run writes no AST stamp and no scan cache.
  `tests/grammar-tamper.test.mjs` exercises both refusals end to end. A grammar is read only when the first
  file of its language needs a parse, and each grammar is hashed once per process (about 6 ms for
  the largest).
- **Stamped.** Every grammar a map relied on appears in `meta.astEngine.grammars` with its source,
  version, ABI and a digest prefix, next to the runtime version. The scan cache namespace
  (`regex+ts@<digest>`) is a digest of the runtime version and every pin, so a bump of either
  starts a cold cache.
- **Checked against the table and upstream.** `tests/grammar-provenance.test.mjs` fails when this
  table and `GRAMMAR_PINS` disagree, when a source is not one of the two trusted upstreams in its
  exact form, or when a grammar's ABI (or the language name an ABI-15 grammar embeds) differs from
  its row. With `CODEWEB_NETWORK_TESTS=1` it also downloads each upstream artifact and compares
  digests. The `grammar-upstream` workflow runs that check weekly and on any change under
  `scripts/grammars/`. That is what catches a swapped grammar committed together with a matching
  row and pin.

To vendor a grammar: verify its ABI under the pinned runtime, record its row here and in
`GRAMMAR_PINS`, then write the compressed copy:

```sh
node -e 'const z=require("node:zlib"),fs=require("node:fs"),[src,dst]=process.argv.slice(1),b=fs.readFileSync(src);fs.writeFileSync(dst,z.brotliCompressSync(b,{params:{[z.constants.BROTLI_PARAM_QUALITY]:11,[z.constants.BROTLI_PARAM_LGWIN]:24,[z.constants.BROTLI_PARAM_SIZE_HINT]:b.length}}))' tree-sitter-x.wasm scripts/grammars/tree-sitter-x.wasm.br
```

## Runtime

The WASM runtime is `web-tree-sitter@0.26.9`, declared in the root `package.json` as an
**optionalDependency** — the regex engine (the default) needs zero dependencies; the tree-sitter tier
is opt-in. If the runtime is not installed, the engine reports unavailable and the extractor falls back
to the regex path per-file.

## The ABI rule (do not skip)

A grammar `.wasm` must sit inside the runtime's ABI window. `tree-sitter-wasms@0.1.13` ships ABI-13
grammars (built with `tree-sitter-cli@0.20.x`) that **fail to load** against `web-tree-sitter@0.26.9`
with a `dylink` metadata error. Always vendor a grammar whose ABI matches the pinned runtime, and bump
both together. The spike that established this was `spike/tree-sitter/` (PR #17; the graduated
prototype was removed from the tree in the perf-quality round — git history keeps it).

## The second trusted source — official tree-sitter org releases (2026-08-18)

`tree-sitter-c.wasm` is the first grammar here that did **not** come from
`@vscode/tree-sitter-wasm`: that package ships no C grammar, and C is the language C++ support is
incomplete without. Charter non-goal 8, as amended by A2, admits a second source under a bar that
is narrower than "any wasm on the internet" and identical in what it guarantees:

1. **The publisher is the grammar's own maintainer** — the `tree-sitter` GitHub org, which is also
   the runtime's publisher. Not a repackager, not a mirror.
2. **The artifact is an immutable release asset**, cited by its exact download URL and tag in the
   table above (a release asset is content-addressed by this file's sha256 either way).
3. **The bytes are pinned and machine-checked** by `tests/grammar-provenance.test.mjs`, exactly
   like every `@vscode/tree-sitter-wasm` row — the digest is what makes the source's identity
   load-bearing rather than a claim on faith.
4. **The ABI is verified against the pinned runtime before vendoring** (ABI 15, loaded under
   `web-tree-sitter@0.26.9` — see the ABI rule above).

What has NOT changed: an unpinned, unverified, or third-party-repackaged wasm is still out. The
Kotlin/Swift blocker below is unaffected — no upstream tree-sitter org release ships their wasm.

## Kotlin / Swift — recorded blocker (2026-07-21)

Kotlin and Swift stay **regex-only**: no trusted prebuilt wasm exists at our ABI. The upstream
grammar packages (`tree-sitter-kotlin`, `@tree-sitter-grammars/tree-sitter-kotlin`,
`tree-sitter-swift`) ship C sources and native `.node` prebuilds — building wasm requires an
emscripten toolchain this project deliberately doesn't carry, and vendoring a third-party wasm of
unknown provenance would break this file's guarantee. Revisit when `@vscode/tree-sitter-wasm`
grows either language (it added Ruby/PHP in the 0.3.x line) or a maintainer produces a pinned
emscripten build. Until then their dispatch edges are absent, not guessed — the same honesty as
every other gap.

## JSON — no grammar, by design (2026-07-27)

The JSON config tier maps imported `.json` files as file-level `<module>` nodes: membership in
the import-resolution universe plus a stat/hash staleness stamp. File **content is never
parsed** — no symbols are extracted, so there is no parser in the loop and nothing to vendor or
pin; the determinism guarantee holds trivially. If per-key symbols ever become a goal, that
upgrade re-enters this file's discipline (a pinned parser with recorded provenance) before it
ships. (Charter note: whether data formats fall under non-goal 8 at all is an open operator
question, recorded in `CHARTER.md` Open questions.)

## Refreshing a grammar

Only the compressed copy enters the tree. The raw wasm stays in a scratch directory, and its digest
is checked there before anything is committed.

```sh
# from @vscode/tree-sitter-wasm
npm pack @vscode/tree-sitter-wasm@<version> --pack-destination /tmp && tar -xzf /tmp/vscode-tree-sitter-wasm-<version>.tgz -C /tmp
SRC=/tmp/package/wasm/tree-sitter-typescript.wasm
# or from a tree-sitter org release (the second source)
curl -fsSL -o /tmp/tree-sitter-c.wasm \
  https://github.com/tree-sitter/tree-sitter-c/releases/download/v0.24.2/tree-sitter-c.wasm
SRC=/tmp/tree-sitter-c.wasm

shasum -a 256 "$SRC"   # this digest goes into the table row and GRAMMAR_PINS
```

Then:

1. Check the ABI under the pinned runtime: `Language.load(bytes).abiVersion` must fall inside
   `web-tree-sitter`'s window. Bump `web-tree-sitter` in `package.json` and the runtime line above
   together if it moved.
2. Update the row in the table above and the matching entry in `GRAMMAR_PINS`
   (`scripts/lib/ts-engine.mjs`): source, version, ABI and sha256. The stamps in
   `meta.complexityEngine`, `meta.astEngine` and the cache namespace derive from `GRAMMAR_PINS`, so
   there is nothing else to edit.
3. Write `scripts/grammars/<file>.br` with the compress command in "How the pins are enforced".
4. Run `node --test tests/grammar-provenance.test.mjs tests/grammar-load.test.mjs
   tests/grammar-tamper.test.mjs`, then the same provenance test with `CODEWEB_NETWORK_TESTS=1`,
   which re-downloads the upstream artifact and compares digests.

Each release, the prep checklist re-inventories `@vscode/tree-sitter-wasm@latest`'s wasm list —
the recorded Kotlin/Swift blocker (above) resolves the moment the trusted source ships those
grammars, and a checklist line is what notices (LNG-F7). The C/C++ question is now closed on both
halves (2026-08-18): C++ vendored from `@vscode/tree-sitter-wasm`, which already shipped
`tree-sitter-cpp.wasm`, under the ordinary bar; C vendored from the tree-sitter org release under
the second-source bar above, because that package ships no C grammar at all.
