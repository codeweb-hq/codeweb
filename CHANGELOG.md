# Changelog

All notable changes to **codeweb** are recorded here. The format is based on
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to
[Semantic Versioning](https://semver.org/spec/v2.0.0.html).

Beyond the usual change groups, releases also carry **Research** and **Capabilities**
notes so validated results, papers, and new tools never get lost in commit history.

Releases 0.10.0 and earlier are kept in
[docs/changelog-archive.md](https://github.com/codeweb-hq/codeweb/blob/main/docs/changelog-archive.md),
so the notes that ship with the package stay short.

## [Unreleased]

### Security
- Hooks and the MCP server serve only a `.codeweb/` map built on this machine (an HMAC in `.codeweb/.origin`, keyed by `~/.codeweb/key`); a committed or copied map gets one rebuild notice. They never adopt `~/.codeweb` from below the home directory, however the path is spelled, and the search for a map stops at the git root. File names, symbol names and other repository text in hook, brief and receipt output are escaped, quoted and capped, and unknown stats counter names are dropped. The test suite uses its own temporary HOME (SEC-02, SEC-03).
- `codeweb --serve` answers only requests addressed to 127.0.0.1, localhost or [::1] on its own port and refuses others with 403, which blocks DNS-rebinding reads of the workspace. It serves only `report.html` and `report.md` with `nosniff` and a same-origin resource policy, picks a free port by default, takes `--port N`, and refuses a port outside 0–65535 before mapping. A busy port prints one line and exits 2 instead of a stack trace (CLI-13, CLI-14, SEC-10).
- Client setup recipes, the first-run banner, doctor, README, docs and the site pin `@ghostlygawd/codeweb@<version npm serves>` instead of running npm `latest` on every client start; doctor warns about an unpinned or dist-tag recipe, and check-consistency fails on one (CLI-22, SEC-19).
- codeweb does not write through a symbolic link in its `.codeweb` workspace. A map refuses a `.codeweb` that is a symlink or contains one unless `--out-dir` is explicit, appends refuse hard-linked files, hooks and the MCP server write nothing into a symlinked workspace, the CI gate's `--history` append refuses symlinks and hard links, and `--serve` refuses paths whose real location is outside the served directory (SEC-06, SEC-10).
- `--open` no longer passes the report path through a shell, so a directory named with `$(...)` can't run commands (CLI-03, SEC-05).
- Reading a repository never runs a command that repository configures. Every git call disables fsmonitor, hooks and signature display and empties every filter driver the repository defines (including drivers added only for worktrees), and ignores dirty submodules; overrides travel in `GIT_CONFIG_*` so no name can split them. ctags runs with `--options=NONE` from an empty directory. Git-lfs is disabled the same way, so LFS-tracked sources map as pointer files in gate and trend worktrees (SEC-20, SEC-23).
- A planted or edited `graph.json` can no longer make codeweb read files outside its repository. A graph's root comes from where the graph sits; a recorded `meta.root` is accepted only if it is absolute, normalized and inside that directory, and every source read the graph names goes through one confined reader (MCP-06, SEC-01).
- MCP path arguments (`graph`, `rules`, `before`, `after`, `target`, `out`) must resolve inside the client's declared roots, the server's working directory (never `/` or the home directory implicitly), or a `CODEWEB_ALLOW_PATHS` entry; `stats.json` is written only beside a `.codeweb/graph.json` (MCP-09, SEC-11, MCP-05).
- MCP tool arguments can no longer become command-line flags in the tools the server spawns. `codeweb_codemod {graph: "--write"}` used to switch the "read-only" tool into write mode and delete source. Every caller value now goes in flag-value position after `--`, the server requires `graph` to be an existing file, and `codemod` refuses `--write` under MCP. `parseArgs` honors `--` (MCP-01, SEC-04).

### Changed
- Records: superseded reports left the tree (`reports/archive/README.md` prints each one from git), `reports/README.md` registers every kept report with the ruling that admitted it, every `docs/specs` file carries a status, and ADR-0003 and ADR-0005 to ADR-0008 record the records policy and decisions that were held only in commit bodies (PRD-13, PRD-14, PRD-15).
- Map results report analysis completeness: `--json` carries `analysis {status, diagnosticCount, recallLimitCount}`, the `mapped` line notes incomplete analysis once, the warning prints once per run, and `doctor` warns on version skew and incomplete maps. Graphs now record `meta.codewebVersion` and `meta.scannerVersion` (CLI-04, CLI-26, CLI-28).
- The default test suite holds no wall-clock assertions: timing checks became child-process hang guards, operation counts or injected clocks, and a guard test fails on any clock read under `tests/`. A clean checkout passes `npm ci && sh scripts/check` under heavy load. The site footer year comes from the newest dated release, and the changelog page omits `[Unreleased]`, so the committed site no longer drifts (QA-07, CLI-32, OPS-21).
- Every install command, link, Action example and registry name points at `codeweb-hq/codeweb` instead of relying on GitHub's rename redirect, and `check-consistency` fails if the old `GhostlyGawd/codeweb` name returns on a public surface. The npm package name stays `@ghostlygawd/codeweb` (ADR-0004) (UX-06, OPS-29, PRD-07).
- Public claims come from one source. FAQ, JSON-LD, `llms.txt` and page metadata live in `site/data/product.json`, and the consistency gate checks every public surface (README, site, built pages, the proof strip, package/plugin/server descriptions) against the barred-claims list, the pilot-framing rule and demo counts taken from the demo graph. The 126× context ratio and the ~490,000-comparisons receipt are withdrawn from public copy until re-measured; the 44%→74% caller-recall result always carries "v0.9.0 pilot, 4 tasks" (CHARTER R4, UX-05, UX-24, UX-19).
- CHARTER.md gains dated market kill criteria: by 2027-02-28, at least 25 external repositories with the gate or MCP configured and at least 5 external issue authors, or feature work stops for a pivot review. The weekly acquisition ledger records the two measures (plus non-release-week npm downloads), retries rate-limited searches, excludes the project's own repositories and maintainers, and fails after two unmeasured weeks; weekly vitals print progress against the criteria (PRD-11, PRD-02, PRD-22).
- The npm package drops maintainer-only scripts and release notes older than 0.10.0 (now in `docs/changelog-archive.md`), and ships the tree-sitter grammars brotli-compressed: 2.15 MB unpacked, down from 19.3 MB. Each grammar is checked against its pinned sha256 and ABI before it loads; a refused grammar prints one line and that language falls back to the regex tier. `meta.astEngine` records every grammar a map used (CLI-23, SEC-22, PRD-24, ENG-29).
- The Claude Code and Codex plugin installs from the npm package, pinned to the version npm serves as `latest`, instead of copying the whole repository (PLG-10).
- MCP tool arguments are validated against each tool's published inputSchema. A wrong type, an empty string, a string over 8192 characters (`body` and `signature` excepted), an unknown key or a broken cross-argument rule returns an isError result that names the argument and what it should be, and malformed input can no longer crash the server. Numbers and booleans must be real JSON values (`"5"` and `"true"` are refused instead of converted); `limit`, `offset`, `window` and `budget` are non-negative integers; `null` on an optional argument means omitted. Malformed JSON-RPC gets -32600, non-object arguments -32602, internal errors -32603. inputSchema roots carry only `type`, `properties`, `required` and `additionalProperties`, and cross-argument rules are stated in tool descriptions (MCP-02, MCP-03, MCP-18, MCP-23).
- Teams is described as planned on every surface. No upgrade line appears on a gate verdict other than a pass, sponsor links answer `CODEWEB_NO_PROMO`, the pricing page offers a waitlist instead of a development app, and the gate Action gains a `promo` input (CHARTER ruling R5).
- Public copy matches its evidence. The 32 s receipt names its earlier engine and host, "no LLM" claims about mapping say "for the native languages", launch drafts describe Teams as planned, and the roadmap follows the 2026-11-28 charter rulings. `check-consistency` now also checks receipt values, speed claims, the roadmap and withdrawn features, and the Teams sweep covers the launch drafts (CHARTER R4, R5).
- `main` has a declared ruleset (`.github/rulesets/main.json`): pull requests with one approval, linear history, no force pushes, and three required checks: `check`, `ci-required` (fails unless every `ci.yml` job succeeded) and `self-gate` (renamed from `gate` so it cannot collide with `release.yml`'s job). The self-gate runs on every PR and exits at once when nothing under `scripts/` changed. `repo-settings.yml` applies the ruleset idempotently when an admin token is present (OPS-08, QA-08).
- The MCP server finds the project from the client's MCP roots, then `CLAUDE_PROJECT_DIR`, then a working directory outside its install directory. A client with no roots (Codex) can name the project with its first absolute `codeweb_map` target, which must hold `.git` or a project manifest and may not be `/`, the home directory, the install directory or a parent of either. A late roots answer still governs, and nothing is adopted while one is outstanding. The Codex plugin uses the portable `plugin.json` plus `mcp.json` layout (PLG-02, MCP-17, PLG-09).
- The gate checks itself: `--prove-red` requires a green baseline and proves each of the five stages can fail; `scripts/check` also runs CI's tree-sitter tier check, the SPEC census and the site-freshness diff, and says what only CI runs; `hook-protect` blocks case variants, symlinks, hard links and Bash writes to harness files, and git commands that switch off the pre-commit gate; `spec_lint` requires each AC's pin to run that AC's own check (QA-06, QA-12, QA-13, QA-14, OPS-20, PLG-15).
- `codeweb <command>` now reaches every documented tool, `codeweb --version` and `codeweb help` work, usage lines name the real subcommand, extra arguments and non-graph JSON exit 2, and `codeweb-mcp --help` no longer waits on stdin. A directory named like a subcommand needs `./name` or `--` (CLI-06, CLI-07, CLI-08, CLI-19, CLI-20).
- Site: primary nav shows on phones; WCAG AA contrast, a skip link and keyboard-scrollable code blocks; WebP screenshots with intrinsic sizes and only referenced assets deployed (product page 1.7 MB to 0.36 MB); correct og:image size; the changelog fits phones and collapses older releases. A Pages workflow deploys only the built site, after each docs/ push and each successful release, once the Pages source is switched to GitHub Actions (UX-16, UX-17, UX-22, UX-28, UX-29, UX-33).
- CI now tests macOS and the exact Node 22.0.0 floor from `engines`. A coverage job holds the shipped modules to measured floors (`tests/coverage-floors.json`) and fails if a shipped file is never loaded. The suite passes from any working directory, and ci-gate and the CLIs have error-path tests (QA-21, QA-25, QA-27).
- New `corpus-smoke` CI job over the six pinned real repositories, with committed diagnostic budgets. The golden suite runs on every platform from a synthetic fixture, and CI fails when a test file SPEC cites executes nothing (QA-01, QA-09).

### Fixed
- Bare calls resolve to another file only with evidence: an import, a star import, package visibility, or a Rust crate's own name. They stay in the caller's language family, never reach another owner's method, and skip builtins, web and Node globals and third-party Python modules. Calls without evidence are reported as `unresolved-identifier` or `unresolved-import`, so the gate catches a definition that was deleted but is still called. Codemod plans list `requiresImport`, and `--write` refuses until they are resolved. On the pinned corpus, diagnostics fell from 164 to 55 on zod, 173 to 88 on ripgrep and 29 to 2 on gorilla-mux; about 4% of the cross-file edges removed were real calls, all in Rust (ENG-31, ENG-03, MCP-07).
- The gate identifies cycles by the edges that close them and duplication by body: renames and moves inside a cycle or a duplicate pass, a copy under a new name or pasted within the same file fails, a line shift between same-name overloads is not a copy, a kept import no longer hides a lost caller, lost-caller lines name the symbol, and an added import no longer pulls the imported module's diagnostics into the change (OPS-02, OPS-03).
- Every doctor spelling (`codeweb doctor [target]`, `codeweb --doctor [target]`, `node scripts/doctor.mjs`) runs the same check and returns the same verdict, exit code and JSON schema. A stale or unstamped map now fails all of them (CLI-09).
- Mapping, the CI gate, briefs and the report no longer break on repositories with directories, files or symbols named `__proto__`, `constructor`, `toString` or other `Object.prototype` members; repository-derived keys live in prototype-free maps (SEC-12).
- The MCP server, `doctor` and other entry scripts start when launched through a symlinked path (macOS `/tmp`, a symlinked plugin directory); before, the server exited silently and Claude Code reported "Failed to connect". The Claude and Codex plugin manifests launch `bin/codeweb-mcp.mjs`, so plugin users get the Node version check (PLG-01, CLI-10).
- The gate can pass on real repositories. Any extraction diagnostic anywhere used to make diff, review and the CI gate exit 2 ("inconclusive"), even on a no-op change, so the gate could not pass on axios, zod, flask, click, trpc, nest or codeweb itself. Completeness is now scoped to the change (AC-41): a diagnostic blocks only when it is new, in a changed file, or in a changed symbol or its mapped neighbors. A persisting ambiguous call outside the changed symbols is a recall limit, but one the change adds, removes or resolves blocks. Pre-existing limits are listed under their own digest heading, `--report-only` and the new `--on-incomplete warn|fail` (Action input `on-incomplete`) relax only those, and the gate footer drops its sponsor link on a non-pass verdict (ENG-01, CLI-01, OPS-01, OPS-32).
- `review --gate` is inconclusive when nothing changed is mapped, `fitness` with no rules reports `status: "no-rules"` instead of a vacuous pass, and the 2,000-line node `loc` cap is reported (MCP-11, MCP-27, ENG-28).
- `scripts/grammars/PROVENANCE.md` listed the Python, Go and Rust grammars as ABI 14; they are ABI 15.
- A long `codeweb_find` query no longer blocks the MCP server. Identifier splitting ran a quadratic regex (200,000 characters took 15 s and every request queued behind it); it is now linear.
- The gate Action runs codeweb from its own pinned checkout instead of cloning `main`, so pinning the Action to a release tag pins the engine too. `codeweb-ref` is now a deprecated, validated override that warns, and the Action keeps the job's Node when it is 22 or newer. Releases up to v0.16.1 still clone `main` unless `codeweb-ref` is set (OPS-07, SEC-07, OPS-35).
- A large optimize result no longer kills a run. The stage writes its JSON through `--json-out` instead of a pipe, and a failed stage prints one line naming its exit status or error code instead of dumping its output (UX-01).
- The MCP registry publish no longer loses a release to one transient error. `mcp-registry.yml` retries `mcp-publisher publish` 10 times, 30 s apart, and stops early with a clear error when the npm version's `mcpName` does not match `server.json`. It runs a pinned `mcp-publisher` (v1.8.21) only after its sha256 matches, because the job holds `id-token: write`. The post-publish check now passes only when the registry marks `server.json`'s own name and version as latest.
- `server.json` declares the 2025-12-11 schema. The current `mcp-publisher` rejects the 2025-07-09 schema it named before.
- Gate PR comment: each target now gets its own sticky comment, so monorepo matrix legs no longer overwrite each other. The action edits only a comment that `github-actions[bot]` wrote for that target, reads every page of comments, and replaces the old review with a "did not complete" notice when the gate stops early. The header names the target and the PR head commit.
- Gate PR comment: rename IDs and every other source-derived field are escaped. An ID containing backticks can no longer break out of its code span. `@mentions`, `#123` references, `$` math and bare links in file or symbol names stay inert, and bidi control characters are removed. Comments still start with the old `<!-- codeweb-gate -->` marker, so older Action versions keep finding them, and the first run after upgrading takes over the old comment.
- `report.html` embeds only real numbers for line, size, edge weight and similarity, and ships a Content-Security-Policy that allows only the report's own inline script by hash.
- The site's install commands, footer and metadata name the version npm serves (`site/data/published-version.json`), not the `package.json` version. The 0.16.1 quickstart failed with `notarget` because npm never got 0.16.1. The release workflow moves the stamp only after npm confirms the publish, and CI fails if the stamp names a version npm lacks.
- Releases publish to npm through trusted publishing (OIDC). There is no long-lived token to expire, which is what broke the 0.16.1 publish. A re-dispatch for an existing tag packs the tag's commit.
- A release goes public only after npm serves it. The workflow requires green CI for the release commit, keeps the GitHub Release a draft until `npm view` confirms the version, fails when the publish credential is missing, publishes prereleases to the npm `next` tag, and never moves GitHub Latest or npm `latest` back to an older version.

## [0.16.1] - 2026-10-31

### Changed
- The repository moved to the `codeweb-hq` organization, and the docs site is at `https://codeweb-hq.github.io/codeweb/`. The MCP registry name changes to `io.github.codeweb-hq/codeweb`. That name goes live with the next successful registry publish; until then the registry still lists `io.github.GhostlyGawd/codeweb` at 0.15.0.

### Fixed
- Map Python `async def` functions and methods. The symbol rule only matched `def`, so no async function became a node and calls into one were dropped or wired to a same-named function elsewhere (issue #104). `SCANNER_VERSION` is now 25, so existing caches rebuild.

## [0.16.0] - 2026-10-02

### Fixed
- Preserve live outer calls after block-local shadows and keep JSX text out of declaration discovery. Multiline callback bodies retain their enclosing function/arrow extents. Cleanup/campaign proposals no longer include the reproduced live-function and phantom-text cases.
- Resolve simple immutable callable aliases and literal Python decorator dependencies; qualify unsupported callable aliases and decorator factories. Respect parameter/callback bindings and ES namespace export surfaces, including cache invalidation on visibility changes.
- Keep useful partial find/explain/context/risk results on CLI and MCP with shared in-band completeness. Incomplete decision gates remain inconclusive.
- Map supported JSX component renders and known function values, including Python handler registration and JSX event properties. Impact follows reference consumers; direct-call answers expose reference users separately.
- Keep incomplete or dynamic maps and JSX component-like orphans out of deletion proposals. Preserve unresolved-target and ambiguous-call diagnostics through extraction caches.

### Added
- Bundle a focused `codeweb` coding skill for mapped caller inspection, reuse comparison and structural edit verification in Codex. Document the plugin installation path and recognize an installed `codeweb-mcp` binary in local configuration checks.
- Add opt-in local evidence receipts to context and review. Agents can compare previously mapped callers with a fresh source snapshot and read bounded historical pages. See `docs/cli.md`.

## [0.15.0] - 2026-09-14

### Added
- Explicit pre-edit baselines survive ordinary and automatic graph refreshes. Agents can
  refresh and verify an edit in one diff call, then check repairs against the same baseline.
- Context responses distinguish list/source-evidence limits from graph uncertainty, with
  actionable freshness and recovery information. Local setup diagnostics report installation,
  graph discovery, source freshness and optional-parser availability without changing source.
- First-use instructions include a tested installed-package cycle walkthrough and a
  baseline-preserving MCP workflow.

### Fixed
- Diagnostic masking recognizes regex statements after multiline control heads while
  preserving division expressions, avoiding false incomplete-analysis reports.
- Package exclusions keep generated Python bytecode and verification-harness caches out
  of the npm artifact, even after the verification suite has run.
- Refreshing verification rejects baselines without valid node and edge arrays before
  changing the live graph. Baseline parsing and fingerprinting use the same bytes.
- Current documentation count checks include SPEC and recognize formatted counts and
  Codeweb possessive phrasing while leaving dated audit and release records historical.
- Known unsupported same-line JavaScript/TypeScript declaration layouts now carry bounded
  source diagnostics. Gates refuse an unqualified clean verdict when either snapshot has
  detected incomplete analysis. This contains the reported false-clean result; it does not
  claim complete syntax coverage or repair every omitted declaration.
- Gate comments use commit links only when the checkout is clean before and after analysis
  and HEAD is unchanged; otherwise locations remain plain text. Comments include bounded
  evidence and investigation guidance.
- Removed unsupported metadata keys from the shipped hook configuration while retaining
  all three handlers and moving their descriptions into adjacent documentation.

### Changed
- Prominent guidance describes mapped-graph limits, exported-symbol exemptions, skipped
  checks, and tested-client scope. Teams availability copy now reflects restricted GitHub
  App access while preserving the ratified planned price and free-local boundary.
- Inconclusive analysis is a non-success result distinct from detected regressions; callers
  must inspect diagnostics rather than interpreting an incomplete comparison as clean.

### Documentation
- Updated contributor guidance, operational graph-schema notes, and a documentation index
  describe the required gate, ownership, provenance, freshness and missing data. Audit
  indexes connect historical findings to implementation and verification records.

### Verification scope
- Runtime analysis remains deterministic, local and free of required third-party dependencies.
  Optional parser installation is not a substitute for the incomplete-analysis checks.
- Structural results do not establish behavioral correctness. Run the relevant product tests.
  Release-candidate test results and artifact hashes are recorded in the accompanying review.

### Also added in product clarity
- Package commands for client setup, local diagnostics, change review, and the existing CI gate.
- Portable change-review HTML with caller evidence, baseline provenance, and explicit analysis limits.
- Report-only gate mode that preserves regression verdicts and still fails on analysis errors.
- A reproducible edit-review demo, a dated Graphify comparison, and pilot and case-study protocols.

### Changed
- Public identity: “See what your AI edits affect.” and “Structural checks for AI code changes.”
- Setup uses shared recipes for five clients and shows an observable caller-query check.
- Findings separate body confidence from priority and provide source evidence and an agent task.
- The public Axios demo is re-extracted from a pinned commit with current engine provenance.
- Agent review details are bounded and report omitted counts; supporting HTML retains full evidence.

## [0.14.0] - 2026-09-02

### Added
- **C and C++ join as first-class languages — 13 native languages ship.** Both follow the
  existing per-language contract (`langOf` + rules, grammar dispatch, regex-tier fallback so the
  AST tier stays optional, fixture-backed extractor suites). `tree-sitter-cpp.wasm` comes from
  the already-pinned `@vscode/tree-sitter-wasm@0.3.1` (ABI 14); `tree-sitter-c.wasm` comes from
  the tree-sitter org's own GitHub release v0.24.2 (ABI 15) — a second trusted grammar source
  ratified by charter amendment A2, with `PROVENANCE.md` gaining a source column and a sha256
  per wasm. The language count now propagates to every surface by NAME, gated by
  `tests/lang-surfaces.test.mjs`, which encodes the live-versus-historical distinction so dated
  records stay untouched.
- **The free-forever boundary and the Teams price intent are published.** New site pages state
  the ratified contract — anything that runs on one laptop against one repo is free forever;
  money buys hosting, multi-repo aggregation, and human attention — alongside the hosted tier's
  price intent (€10 per active author per month, active author = committed in the last 90 days,
  flat and unlimited). Both pages ride every prose sweep via `PROSE_FILES`, and
  `tests/boundary-pricing.test.mjs` pins the wording on both sides of the boundary.
- **Two launch pages that argue on re-derivable numbers.** An LSP FAQ ("why not just an LSP")
  and a comparison page, both first-class in the site's page table, the sitemap, and
  `PROSE_FILES`, and both reachable by clicking from the homepage. Every number on them traces
  to a committed receipt; the honesty ledger renders straight from `product.json`'s don't-claim
  list, so a receipt re-run moves the page.
- **Three upgrade moments, and the zones that stay ask-free.** The gate comment's footer carries
  an org-dashboard line, the trend rail nudges at five or more snapshots in text mode only, and
  the report footer keeps its attribution. The anti-placements are hard rules with tests: never
  in an MCP tool response, never in a hook card, never on an error path, computed only from
  local counters, one line, and suppressible via `CODEWEB_NO_PROMO=1`.

### Changed
- **The site and README lead with the deterministic regression gate.** The gate is the story;
  the map and graph support it. The ratified identity line is unchanged and still enforced
  verbatim on all four surfaces.
- **The gate Action's examples pin a release tag, and gate adoption is observable.** Copy-paste
  surfaces name the shipped version instead of `@main` (the release roll now keeps them
  current), and the weekly acquisition ledger reports the real status of its adoption search
  instead of silently recording a null when the search cannot connect.

### Fixed
- **Four benchmark instruments repaired, so every number re-derives.** `node bench/run-all.mjs`
  exits 0 again. Every failure was in the instrument, not the product, and all four reproduce at
  pre-release HEAD: the correctness-query oracle dropped `ref` edges the shipped cycle walk has
  always followed (all five families now measure 0 disagreements over 497,864 comparisons);
  edit-safety imported a module deleted in July and crashed at import, taking six hypotheses
  down with it; the auxiliary harness flagged the footer's hyperlink as a network fetch and
  carried a stale tool-count table; and the performance harness tripped over a `/tmp` symlink.
  No published number moved as a consequence of the repairs.
- **Release drift audit (`CLAUDE.md`, 150 · Drift Audit) — two claim-bearing corrections.**
  `product.json`'s F10 "Sharded subgraphs" (mirrored to the product page) advertised a
  capability whose implementation was deleted on 2026-07-19 by a measured decision recorded in
  `bench/results/scale-typescript.json` → `previous.shardsDecision`: the monolithic graph loads
  fast enough at 16k symbols, and the answer-preserving shard contract was never wired to a CLI
  or MCP surface. The feature line is withdrawn rather than restored — the code is gone, and git
  history holds it if a 100k-symbol case ever appears. This resolves charter row C9 the way C8
  was resolved: claim-bearing copy does not ship a feature that does not exist. In the same
  pass, the latency and scaling figures on the honesty ledger and the claim table were refreshed
  from the regenerated `bench/results/performance.json` — they had been stale in the pessimistic
  direction (worst-case p95 51.9 ms on 3,215 symbols, not 264 ms on 3,201).
- **The MCP registry manifest's description said 27 tools while 28 ship.** `server.json`'s
  description was the one tool-count surface no sweep read; it now self-heals through the
  release roll like every other mirrored count.

## [0.13.0] - 2026-08-17

### Added
- **Evidence-backed README proof and acquisition visuals.** A compact benchmark strip links its
  three claims to the existing research ledger, three conversion badges lead to the npx trial,
  live demo, and Claude Code install, and a zero-dependency renderer turns completed daily npm
  data into an accessible, mobile-readable line chart near the top of the README. Its large
  headline shows the latest seven completed days while the line preserves the daily trend. The
  scheduled acquisition workflow retains the weekly counter ledger and refreshes the chart
  without a new service, secret, or user-level data. The opening section now exposes the copyable
  `npx` command, and the quickstart includes a sanitized terminal replay captured from a real
  0.12.0 run against pinned Zod source.
- **JSON config-file support (file-level).** Imported `.json` files are now first-class map
  nodes: default imports, named imports (TS `resolveJsonModule`), namespace imports,
  `require('./config.json')`, and extensionless `require('./config')` all resolve to a
  `<path>:<module>` node — so impact/callers answers cover config edits, mapped json files
  carry staleness stamps (edits and deletions get flagged), and the pre-edit hook cards
  `.json` edits with the in-repo importer list. File-level by design: json content is never
  parsed — no symbols, no grammar in the loop, determinism untouched — and an orphan json
  file (nothing imports it) never becomes a node, so lock files add no noise. Scan-cache
  format bumps to v18 (one cold re-extract per workspace on upgrade).

### Added
- **The after-edit gate loop is completable by any MCP client (AC-9).** `codeweb_refresh`
  gains `snapshot:true` (also `refresh.mjs --snapshot`): the pre-refresh graph is preserved as
  `graph.prev.json`, and `codeweb_diff`'s two arguments are now optional — `after` defaults to
  the discovered graph and `before` defaults to that snapshot — so the prescribed
  refresh-then-diff loop no longer needs the plugin's shell copy step. A missing snapshot gets
  an actionable remedy naming the exact call.
- **`codeweb_dependents` — the 28th tool (AC-10).** The complete "who do I break?" union
  (call + import + inherit + test + ref edges, tagged by kind) was CLI-only; it is now a
  first-class MCP tool derived from the same manifest entry, budgeted with true totals, and
  `codeweb_callers` points at it for the full-union question.
- **Staleness honesty reaches the advisors (AC-11).** Every spawned graph-consuming reply now
  carries the call-time staleness verdict (previously only the orient family was annotated —
  `codeweb_simulate` could pre-flight a refactor from a week-old map with full confidence), and
  the overlap-independent advisors (deadcode, risk, hotspots, break_cycles, reading_order,
  simulate, placement, fitness) joined the auto-refresh set. Overlap-consuming advisors stay
  out by design: refresh drops overlaps, so they get the annotation, never a silent refresh.
- **Agent-fallback maps carry their provenance (AC-12).** The codebase-anatomy skill's
  `meta.engine` stamp (hybrid | tools | read) is now read downstream: the briefing payload and
  the session-start injection caveat agent-extracted maps as unverified, instead of answering
  with deterministic-tier authority.

### Changed
- **Claim values now trace to receipts, mechanically.** `check-consistency` gained
  `auditClaimValues`: the published headline stats (the 74%/44% recall pair, the ~126×
  impact-cost ratio, the "more than N comparisons" floor) are recomputed from their committed
  receipt files and every surface restating a different value fails the build — closing the
  drift class behind charter C6, where a re-run moved a receipt and every surface silently kept
  the old number. Deliberately out of scope: the ±-form deltas (three legitimate values from
  two receipts share one textual form). The requirements companion gained a one-way parity
  check (a YAML-traced AC id must still exist in SPEC.md); the reverse — new ACs needing trace
  records — is a re-baseline, which stays the operator's requirements process.
- **A weekly-vitals workflow is drafted** (`weekly-vitals.yml`): the full gate, prove-red, and
  the bench budget gate on a Monday schedule, so SPEC's kill-criteria tripwires can trip
  between pushes (nothing executed for 18 days straight in August). Merging it is the
  operator's adoption decision, recorded in the file header.
- **The evals floor grew from one product case to four** (MCP initialize, tools/list carries
  the new tool, query --help), release tooling gained CLI smoke tests (`version-sync` no-op on
  an aligned repo; `screenshot` usage-not-stacktrace), `bench:all` now measures the tools/list
  definitions surface (`toolsListBytes` — measured, not gated: the descriptions are P1's
  experimental subject), `trend --json` emits one line (NDJSON-appendable), the impact answer
  states its closure semantics (`call+inherit`; ref/import/test users via dependents), a dead
  bench helper was removed, the graph schema's additive-only versioning stance is recorded in
  the reference, and the extractor's cache-invariant map got its one page
  (`docs/extractor-invariants.md`) — measurement over refactoring, per the hotspot ruling.
- **The distribution trigger's second arm is finally measurable.** The weekly acquisition
  ledger now records `gateReposExternal` (unique external repos referencing the gate Action in
  a workflow file, via public GitHub code search — same no-telemetry ethics as every counter).
  The parked Teams tier's own trigger (">10 external repos on the gate Action") could never be
  observed firing before.
- **The gate Action is stranger-ready.** `codeweb-ref` now really accepts a commit sha (clone
  `--branch` fails on shas — branch/tag keep the shallow clone, shas fall back to
  clone+checkout); a new `history` input persists a small cross-PR metrics ledger via the
  Actions cache and renders the structural trend line in the sticky comment (previously the
  trajectory feature was unreachable by adopters); the docs pin the action and `codeweb-ref`
  to release tags instead of `@main` and show the monorepo matrix pattern. The self-gate
  dogfoods `history`.
- **The gate joined the product loop.** A first map of a repo with `.github/` now prints a
  fourth `next:` line pointing at the CI gate, and every report/demo footer carries a
  "gate your PRs" link — the team-lead doorway existed only in docs before.
- **The Marketplace-publish step is gone (charter non-goal 6).** Publishing auto-triggered
  whenever a `VSCE_PAT` secret existed — a secret must not be able to override a standing
  instruction. The `.vsix` still builds and attaches to every release; the removal is recorded
  in place and pinned by the workflow test.
- **Grammar provenance is machine-verified.** `PROVENANCE.md` records a sha256 per vendored
  wasm and `tests/grammar-provenance.test.mjs` recomputes them (both directions: no digest-less
  wasm, no phantom rows) plus the runtime-pin pairing; the refresh recipe now names the
  `ts-engine.mjs` version stamp, and release prep inventories `@vscode/tree-sitter-wasm@latest`
  so the recorded Kotlin/Swift/C/C++ blockers resolve the moment upstream ships them.
- **The LSP question is answered on the deciding surfaces** (product page + README): an LSP
  answers one hop on demand in an editor session; codeweb builds one deterministic whole-graph
  artifact agents query over MCP and CI diffs to gate a PR. Capability comparison only — no
  invented numbers.
- **Non-Claude MCP clients get the full loop, documented.** The start page now carries
  per-client registration blocks (Cursor, Windsurf, Codex CLI, Gemini CLI, plugin-less Claude
  Code) and a paste-ready rules snippet that teaches the before/after edit loop — the ambient
  behavior the Claude plugin's hooks provide, for clients that surface neither hooks nor the
  server's built-in instructions. The README names the loop's entry tools and links both.
- **D4 closed — the last Spring-Cleaning debt item.** `codeweb_risk`'s ranking assembly moved
  into `lib/risk.mjs` (`rankRisk` — one truth for the CLI and a future MCP fast path), and
  `run.mjs`'s banner now reads optimize's `--json` totals instead of scraping its prose (a
  wording tweak used to silently blank the ready/LOC fields; humans keep a rendered headline
  and `CODEWEB_VERBOSE=1` shows the full advisory from `optimize.md`).
- **D1 residue closed.** `reading-order`'s CLI budget default now derives from the tool
  manifest via `budgetOf()` (the 40-vs-20 two-literal pair is gone — the manifest is the one
  truth); `campaign`'s deliberate CLI/MCP budget divergence is documented at the site; and the
  release gate now flags a `TOOL_BEHAVIOR` entry whose manifest spec was removed (dead
  behavior — the reverse already threw at startup).
- **The post-edit hook warns once, on one channel.** The structural warning rides the
  structured `additionalContext` only; stderr is the fallback when that write fails — the same
  warning used to arrive twice.
- **External-review verdicts now record the reviewed commit** (`git rev-parse HEAD` of the
  clone, first line of the verdict) — an adopt/avoid ruling without the commit it judged was a
  claim without a source.

### Fixed
- **C7 truth sweep (2026-08-16 drift audit).** The charter-ruled-fabricated sponsorship cost
  premise still shipped through surfaces the claims gate never read: the report and demo footer
  tooltips, `trend.mjs`'s five-snapshot rail, and the FUNDING.yml comment. All now carry the
  ratified support framing, single-sourced from `product-copy.mjs` (`SPONSOR_LINE`), and the
  gate closes the class — the cost-premise scan now sweeps every prose surface plus
  FUNDING.yml, trend, and the gate comment; the generated artifacts (report template, live
  demo) and the remaining site pages joined `PROSE_FILES`; and a numeric public claim hardcoded
  in any script outside `product-copy.mjs` fails the build. Also corrected in the same sweep:
  the README's 126× claim is attributed to the simulated grep loop its receipt actually
  describes, the 74%/44% line carries its v0.9.0-pilot qualifier, the research page dates its
  frozen receipts, the downloads page footer no longer claims "zero third-party requests" while
  reading the public npm API, the README banner alt carries the ratified job line, and four
  stale doc facts were fixed (two `cli.md` env rows, the `reference.md` extractor language
  note, and the AST decision-record header).
- The social-preview source is now a center-safe 1280×640 JPEG. Important copy remains visible
  in narrow mobile crops, and the generated site publishes matching JPEG Open Graph metadata.
- The npm downloads dashboard now starts at the package's actual first publication date
  (2026-07-19), excludes the newest three incomplete UTC days, identifies its cutoff, and calls
  downloads package retrievals instead of users.
- The mcp-registry workflow now chains off the release workflow via `workflow_run` (gated on
  success) — its previous `release: published` trigger could never fire, because events created
  with `GITHUB_TOKEN` don't trigger workflows. codeweb's first registry listing
  (`io.github.GhostlyGawd/codeweb`, v0.12.0) was published by manual dispatch; future releases
  republish automatically.

## [0.12.0] - 2026-07-25

### Added
- **MCP-registry publishing is automated** (`.github/workflows/mcp-registry.yml`): every
  published release now submits `server.json` to registry.modelcontextprotocol.io via GitHub
  Actions OIDC — no browser login, no stored secret. The server name and the npm package's new
  `mcpName` field carry the canonical `io.github.GhostlyGawd/codeweb` identity (casing matched
  to the namespace's existing registry listings); this release is the first whose npm tarball
  ships the `mcpName` ownership handshake the registry requires.

## [0.11.0] - 2026-07-25

### Added
- **A terminal-editorial redesign of the whole site** (owner-approved mock). Near-black paper,
  JetBrains Mono everywhere, a Doto dot-matrix wordmark and numerals, square corners, film
  grain, viewfinder frame — and one accent, spent only on meaning. The homepage opens on the
  live axios map with `merge()` pre-selected and its 56-function blast radius lit in
  chartreuse; the map itself went dithered (pixel-square nodes, stippled edges, HUD crosshairs).
  Benchmark stats render as pixel-block meters (grep 44% vs codeweb 74%). Fonts are
  self-hosted, same-origin; the social-preview card matches.
- **The report UI itself is redesigned to the same system.** Domain bubbles became dithered
  square blocks with their symbol count set inside; edges are straight stippled strokes with an
  accent "blast" state, so a selection's impact reads at a glance; the selected node wears the
  accent with a viewfinder frame. The masthead is a mono-caps HUD (pixel glyph, boxed tabs,
  square search and buttons), findings badges are monochrome (accent = high-confidence only),
  and every place a hue used to carry data — domain slots, matrix cells, treemap density — now
  uses a luminance ramp, which survives every kind of color-vision deficiency by construction.
  Dark is the default; light is an explicit paper mode and `auto` follows the OS. Labels get a
  deterministic screen-space collision cull, so dense graphs stop rendering as label mush.
- **A README banner in the brand language** (`assets/brand/banner.png`): Doto wordmark, pixel
  glyph, caps tagline, and a dithered mini-map with one accent-selected node. The pipeline
  SVGs (`demo.svg`, `pipeline.svg`) and the homepage stage illustrations are redrawn in the
  same square/stipple/single-accent language.
- **An unlisted npm-downloads dashboard** at `/downloads.html`: daily download counts of
  `@ghostlygawd/codeweb` over time, fetched client-side from npm's public API and drawn as a
  dependency-free SVG. Built with the site but excluded from the sitemap and linked from nowhere.

### Changed
- **One ratified identity, on every surface** (`CHARTER.md`, new at the repo root, with a
  `CLAUDE.md` pointer so agents read it first). The job line — "Your agents break less code
  and burn fewer tokens." — now leads the README, the site homepage, tagline, and og titles,
  and the npm / plugin / marketplace / MCP-registry / GitHub-About listings; `check-consistency`
  reads the line from the charter and fails any of those surfaces if it drifts. External review
  is billed as a feature note, not a second mode. The support copy drops the "AI bills from
  benchmarking" story, ruled fabricated in the charter's interview (C7): sponsoring supports
  the project and sponsors get featured README/site placement, and the enterprise offer
  softens to an email doorway — no price, no SLA claim. `docs/ROADMAP.md` is rewritten to the
  charter's Now/Next/Not-now with dated corrections, and the two strategy documents carrying
  the fabricated cost premise now open with correction banners.
- **The funnel leads with the trial.** A "Try it on your repo" section (the npx one-liner) sits
  directly under the README hero, and the homepage hero carries the same command — seeing your
  own repo mapped is the pitch. The axios case study is demoted from a bold callout to a plain
  link under the screenshots. The README masthead drops the hero graphic and the decorative
  engine/MCP/sponsor badges: a text wordmark, the tagline, and three badges (CI, npm, license).
- **Every screenshot and the live demo now show the redesigned report.** The demo is the same
  committed axios graph re-rendered through the new template (274 product symbols, 8 domains),
  the five README/site screenshots are re-shot from it, the blast-radius caption now states
  what the committed graph actually contains (27 call edges into `AxiosError` — the old "58
  users" figure doesn't match this artifact), and the injected demo nav matches the HUD
  (caps, square, no pills).
- **Plain-language pass over the whole marketing funnel.** The README, homepage, and plugin
  listing now state what codeweb is instead of performing the problem — the rhetorical-question
  opener and "Today…" windup are gone, and the proof bullets carry spec-sheet labels
  (Correctness / Duplication / Speed at scale / Agent lift / Limits). Study apparatus left the
  pitch too: the hero's grep-vs-codeweb benchmark table, the "referee"/"oracle" framing, and
  the outbound vite/axios repo links are gone or moved behind the evidence ledger — the pitch
  says what you get; the research page says how it was measured. The proof section is now
  "Benchmarks": benefit-first bullets (callers found 44%→74%, impact answers at 1/126th the
  tokens, renamed-duplicate detection text search can't do) with no meta-talk about our own
  rigor — the 32/33 pre-registration story lives on the research page. Engineering properties
  left the marquee: the DETERMINISTIC · READ-ONLY · ZERO-DEPENDENCY strip is gone from the hero
  (README and hero.svg), and the plugin/marketplace listings say "27 MCP tools" — read-only and
  zero-dep stay where the worry arises, in install and trust copy. Shorter sentences,
  stats stated as outcomes ("+0.31 recall" now reads "with grep agents found 44% of a
  function's callers; with codeweb, 74%. Your agents break code they don't see"), and the
  MCP tool list regrouped by when agents meet each tool (which also
  surfaces `codeweb_explain`, previously undocumented in the README). Density is now gated:
  marketing paragraphs cap at ~55 words, enforced by `tests/copy-density.test.mjs`, with the
  voice rules recorded in `CONTRIBUTING.md`. And the README is a landing page again: its
  reference half — outputs, per-tool docs, the capability table, the full MCP tool groups, the
  component tree — moved to `docs/reference.md`, linked per-job from the README (which drops
  from ~650 to ~330 lines). Two overclaims corrected:
  the homepage no longer calls 16k+ graphs "measured green" (the expand-all receipt says
  `green:false` at that scale), and the pre-registration page no longer says the full study
  re-runs in CI (CI re-measures the standing budgets; the study re-runs via `bench/run-all.mjs`).
  The stale "286-test suite" figure is dropped or time-qualified everywhere it appeared.
- **The regression gate is ONE verdict with a declared strictness knob.** `gateVerdict` (graph-ops)
  now backs diff/CI, simulate, the post-edit hook, codemod, and `review --gate`; payloads carry
  `verdict.check` (`orphan-gate` vs `call-caller-preflight`), exported symbols that lost every
  in-edge are LISTED and flagged exempt instead of silently dropped, and every doc states the real
  rule. simulate/codemod speak for their own check instead of borrowing the gate's.
- **`run.mjs` joins the fleet's stream contract**: results (the done block, or the new `--json`
  one-liner) on stdout, progress on stderr; wrong-path targets exit 2, not the stage-failure code.
- **`codeweb_context`: `bodies: "windows"|"full"` replaces `full`'s second meaning** — `full` is
  the unabridged-list switch only. Agents wanting whole caller bodies pass `bodies:"full"`.
- **One pagination dialect over MCP**: `offset` honored on risk/hotspots/break_cycles,
  `nextOffset` beside every `remaining`, reading_order surfaces its truncation, and the MCP layer
  now rejects unknown argument names and non-boolean booleans the way the CLI always did.
- The shared parser coaches: did-you-mean on unknown flags, `--flag=value` accepted, and the
  no-map cause+remedy is APPENDED to a tool's usage instead of replaced by it.
- One name per concept: "domain" everywhere the report/brief/og said "areas"; deadcode's heading
  hedges up front and shows the `annotate --suppress` door; "blast radius" defined at the lens,
  settings, and optimize surfaces.

### Fixed
- **`find_similar.count` is the true match total again** (it reported the capped length), with
  `more.remaining` when capped.
- Three product-page tool cards rendered the literal word "undefined" (data key drift); the site
  build now fails on a desc-less tool.
- The CI gate action stamped "structural regressions" over setup failures — exit 2 now names the
  shallow-checkout cause and remedy, ci-gate forwards the child's stderr tail, and the quickstart
  bins exit 2 (never the regression code) on old Node.
- `codeweb_map` failures keep the extractor's escapes-first explanation instead of a beheaded
  stderr tail recommending a flag the tool cannot pass.
- The pre-edit hook no longer returns `permissionDecision: "allow"` — it is advisory context only.
- The SessionStart hook says one line (once per workspace) on an unmapped repo with source,
  instead of the silence that read as "the plugin doesn't work".
- annotate refuses to invent a fresh `.codeweb/` in an unmapped cwd; refresh/fitness/placement/
  codemod resolve graphs through the one loader.
- Docs that lied outside the consistency sweep (README's gitignored "bundled sample", agent-tools'
  stale tool count, tests/README's Node floor, the runbook's test count, marketplace.json's
  version) — corrected and swept from now on; new `docs/cli.md` tables every bin, flag,
  environment variable, and exit code; new `CONTRIBUTING.md`.
- `site/data/product.json`'s (currently unrendered) `elevator` still said "24 deterministic MCP
  query tools" — corrected to 27, and `check-consistency` now scans every prose string in the
  site data file so this class self-catches.

[Unreleased]: https://github.com/GhostlyGawd/codeweb/compare/v0.16.1...HEAD
[0.16.1]: https://github.com/GhostlyGawd/codeweb/compare/v0.16.0...v0.16.1
[0.16.0]: https://github.com/GhostlyGawd/codeweb/compare/v0.15.0...v0.16.0
[0.15.0]: https://github.com/GhostlyGawd/codeweb/compare/v0.14.0...v0.15.0
[0.14.0]: https://github.com/GhostlyGawd/codeweb/compare/v0.13.0...v0.14.0
[0.13.0]: https://github.com/GhostlyGawd/codeweb/compare/v0.12.0...v0.13.0
[0.12.0]: https://github.com/GhostlyGawd/codeweb/compare/v0.11.0...v0.12.0
[0.11.0]: https://github.com/GhostlyGawd/codeweb/compare/v0.10.0...v0.11.0
