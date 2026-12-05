# DECISIONS — append-only ADR log

One entry per load-bearing choice. Never rewrite an old entry; supersede it
with a new one. Format: `## ADR-N — title`, then Date / Status / Context /
Decision / Consequences.

Scope boundary (ruled at the 141 gate, 2026-07-26): this file holds harness
and dependency ADRs — the entries `scripts/spec_lint.py` greps for.
`docs/decisions/` remains the home of product design history; nothing moves.

## ADR-0001 — Instantiated from the goal-prompts golden-path template

Date: 2026-07-26
Status: accepted
Context: codeweb (@ghostlygawd/codeweb v0.12.0) — a mature, zero-dependency
Node.js MCP server + CLI, 918-test suite, 7 CI workflows. No VERDICT.md
exists; the mandate is the operator's dispatch of the "All Build Goal
Prompts" conductor (2026-07-26) and the operator's explicit "Do everything"
go at the `reports/SCAFFOLD.md` Phase 2 gate, ratifying that report's
install plan and rewrites (a)–(d). Template source: GhostlyGawd/goal-prompts
commit `984266d` (MIT), `template/` directory; contract at `docs/harness.md`.
Decision: This repo uses the goal-prompts golden-path harness, grafted
(15 files, clobbering nothing), with these recorded deviations:

- **(a) Node commands inside the gate.** `scripts/check` wires the repo's
  existing checks — `npm test` (the product suite) and
  `node scripts/check-consistency.mjs` — after spec lint and the harness
  tests, and retains the template's evals step (`python3 evals/run.py`) as
  step 5/5. (SCAFFOLD.md's four ratified lines omitted the evals step while
  its own plan copied `evals/` for the gate; the coherent reading — keep the
  template's lint → tests → evals contract — is recorded here rather than
  drifted into.) The four enforcement moments are unchanged: PostToolUse
  after every edit, pre-commit, CI on every push/PR, and the 144 ship gate.
  Deliberately not wired in: bench budgets (load-sensitive; CI-only) and the
  site build + docs freshness diff (writes the tree; CI-only).
- **(b) PROTECTED narrowed to the explicit harness manifest** in
  `scripts/hook-protect` and `.github/CODEOWNERS`: in codeweb, `scripts/`,
  `.github/`, and `.claude/` are shipped product surface (91 of the npm
  tarball's 116 files live in `scripts/`), so the template's directory
  prefixes would lock the agent out of the product. The manifest:
  `scripts/check`, `scripts/spec_lint.py`, `scripts/hook-check`,
  `scripts/hook-protect`, `.githooks/`, `.github/workflows/check.yml`,
  `.github/CODEOWNERS`, `.claude/settings.json`, `tests/harness/`,
  `evals/run.py`. File entries match exactly (prefix matching would catch
  product files like `scripts/check-consistency.mjs`).
- **(c) npm publish exclusions.** `package.json` `files` gains negations for
  the four harness scripts so no shell/Python tooling ships in the product
  tarball — the "zero deps, runs 100% locally" claims stay exact.
- **(d) Python 3 as dev tooling only.** Contributors and CI need `python3`
  (CI pins 3.12) for spec lint, harness tests, and evals. No runtime
  dependency is added; the charter's zero-required-deps invariant holds.
  `spec_lint.py`'s dependency rule reads `requirements.txt` only; Node
  dependencies stay guarded by the existing review and consistency gates.
- **(e) `.githooks/pre-commit` sanitizes git's hook environment.** Git
  exports `GIT_INDEX_FILE`/`GIT_DIR`/`GIT_WORK_TREE` to pre-commit hooks;
  the product suite spawns git inside fixture repos (ci-gate, history
  mining P1–P6, `trend --git`), and the leak pointed 11 such tests at this
  repo — red under the hook, green everywhere else, measured at install.
  The hook unsets the three vars before exec'ing `scripts/check`, keeping
  the gate identical at all four enforcement moments.
- **Landing spots (ruled at the gate).** The template contract lives at
  `docs/harness.md` (graft mode never clobbers an existing file, so the
  repo README stays); `CLAUDE.md` points to it. This file holds
  harness + dependency ADRs; `docs/decisions/` keeps design history.

Consequences: The harness layer changes only by operator hand — the
PreToolUse hook blocks agent edits to the manifest, and CODEOWNERS routes
its reviews to @GhostlyGawd. Every Python dependency ever added needs its
own ADR here. The gate costs roughly a minute per edit (PostToolUse runs
the full suite) — accepted knowingly at the gate; the operator may trim the
wiring later by hand. Both charter-silent rulings above are mirrored into
`CHARTER.md` Open questions in the install change, per `CLAUDE.md`.

## ADR-0002 — Owner delegation and harness changes for the remediation program

Date: 2026-11-28
Status: accepted
Context: The operator delegated ownership on 2026-11-28 ("You are the owner and long term
maintainer of this codebase. You don't have to stop to ask for my approval."). The 2026-11-27 audit
found that the gate itself misleads: `--prove-red` reports OK on an already-red gate and plants
only a Python canary; five timing tests flake under load and a clean checkout fails
`npm ci && sh scripts/check`; the PostToolUse hook runs the full ~115 s gate after every edit and
its comment claims exit 2 blocks an edit that is already on disk; `hook-protect` misses case
variants, Bash writes and symlinks; `spec_lint` accepts any `ac_<n>` substring as a pin.
Decision: CHARTER ruling R3 authorizes harness-layer changes for these defects. The delegated owner
reviews them in place of the operator. ADR-0001's structure stands: one gate, four enforcement
moments, the harness manifest, and agent edits blocked by default. Each harness change lands in
its own commit that names this ADR.
Consequences: Harness edits in this program are made deliberately, by a lead who records them
here, not by a task agent working around the block. A future operator can revert any of them
commit by commit.


## ADR-0003 — Records policy: reports are records, superseded documents leave the tree

Date: 2026-11-28
Status: accepted
Context: The 2026-11-27 audit (findings PRD-13, PRD-14 and PRD-15; working copy outside this repo)
found three problems with the project's records. Process prose outweighs product code: at commit
`f039e56`, tracked Markdown outside `commands/`, `skills/` and `agents/` was 1,764,084 bytes
against 1,055,596 bytes of `.mjs` and `.js` under `scripts/`, `bin/`, `hooks/` and `editor/`
(excluding `scripts/grammars/`), a ratio of 1.67. Several reports contradicted the charter or the
live state, and the status documents written to reconcile them had gone stale too. Load-bearing
decisions were recorded only where a successor cannot read them: 257 commit bodies cite
`claude.ai/code/session_…` links that open for one account only, one handoff file points at an
agent memory outside the repo, and some choices have no written rationale. This file's preamble
scopes it to harness and dependency ADRs; this entry and ADR-0005 to ADR-0008 widen it to records
and product decisions. `docs/decisions/` stays the home of product design history.
Decision:

- **Reports are records, not plans.** A new file or folder under `reports/` needs a dated owner
  ruling first, recorded here or under `docs/decisions/`, and a row in the register in
  `reports/README.md` that cites it. This ADR is the ruling for every report kept on 2026-11-28.
- **Correct, or take out of the tree.** A kept report that contradicts the charter or the live
  state gets a dated correction note at its top. A superseded working document (plan, index,
  status inventory, finished checklist, fix or build log, or a scan the charter or later work
  superseded) leaves the tree. `reports/archive/README.md` keeps one row per removed path: a
  summary, why it left, its last commit and the `git show` command that prints it. Links to the
  old path are updated in the same change. Nothing the charter, `SPEC.md`, a test, the site build,
  the README or a kept document links to is removed without updating that link.
- **What stays.** Research receipts and everything under `bench/`, this file and
  `docs/decisions/`, `evidence/`, and dated records the charter cites (`reports/COMPETITIVE.md`,
  `reports/REVENUE.md`, `reports/SCAFFOLD.md`) stay and are corrected in place. So do the reports
  a test or `OPERATOR-ACTIONS.md` reads: `LAUNCH-KIT.md`, `launch/`, `CRO.md`, `FUNNEL.md`,
  `RETENTION.md`, `SEO.md` and `submissions/`.
- **The 2026-11-28 reconciliation.** 23 reports and the 2026-09-14 documentation-audit folder
  left the tree; `reports/archive/README.md` lists each one. Corrected in place: `COMPETITIVE.md`
  (C6, R4), `REVENUE.md` (A1, R5), `LAUNCH-KIT.md` and `launch/` (R1, R4, R5), and the
  `submissions/` status table (registry and awesome-mcp-servers rows re-checked live).
  `docs/ROADMAP.md` gained one paragraph stating R1's order; its refresh is separate work.
- **Specs carry a status.** Every `docs/specs/*.md` has a `status:` line: `proposed`, `building`,
  `shipped@vX.Y.Z`, `done@vX.Y.Z` (experiments and plans) or `abandoned`. A shipped or done
  version must be a released changelog section, and a shipped spec may not still call itself
  unreleased.
- **A session link is not a rationale.** A commit body states its reason in its own words. A
  `claude.ai/code/session_…` link may accompany that text but never replaces it. Decisions go in
  this file or `docs/decisions/`, one ADR per decision so each is findable by its heading.
- **Records recovered with this entry.** Python in the gate is already recorded in ADR-0001 (d).
  `bench/experiments/efficiency-pilot.STATE.md` told readers to load an agent memory outside the
  repo; it now says so, and the committed files are the record. The numbered briefs come from the
  goal-prompts library ADR-0001 names as the harness template source (`GhostlyGawd/goal-prompts`
  at `984266d`): 141 scaffolds the harness, 142 writes `SPEC.md`, 143 implements to spec, 144 is
  the ship gate, and 150 is the drift audit `CLAUDE.md` asks for at each release (compare every
  claim-bearing surface with `CHARTER.md` and correct what drifted). The removed conductor index
  links the brief texts (`reports/archive/README.md`, `INDEX.md`).

Consequences: `tests/records.test.mjs` fails on an unregistered report, a register row whose
ruling does not exist, a register row other than the 13 records kept on 2026-11-28 that cites
this ADR, a report deleted after `ac01ad5` without an archive row (committed deletions are checked
outside shallow clones, uncommitted ones always), an archive command that does not print its
file (outside shallow clones), a kept file that links to a removed path or to a missing file
under `reports/`, and a spec without a valid status. Measured with the method above at the base
of this change (`cdae35c`): 1,810,409 bytes of Markdown against 1,215,292 bytes of code, 1.49.
After it: 1,392,283 bytes against 1,215,315, 1.15. Markdown still outweighs code; the largest remaining
blocks are `docs/changelog-archive.md` (read by the site build) and the dated reviews and round-2
specs in `docs/`, which kept documents link to. Every new report now costs a ruling, which keeps the records few enough to keep true.

## ADR-0004 — The npm scope stays @ghostlygawd after the org move

Date: 2026-11-28
Status: accepted
Context: The repo moved to the `codeweb-hq` GitHub org, and the MCP registry name moved to
`io.github.codeweb-hq/codeweb`. The npm package is still `@ghostlygawd/codeweb`, a personal
scope with one maintainer (PRD-07, PRD-15). T5.1 moved every repo, site and registry reference
to codeweb-hq and had to decide the scope too.
Decision: The package keeps the `@ghostlygawd/codeweb` name for now. A rename breaks every
existing install, every `npx -y @ghostlygawd/codeweb` line in users' docs and CI, and every MCP
client config that names the package. It also needs an npm org and a trusted publisher for it,
which only the account owner can set up (OPERATOR-ACTIONS.md). The consistency gate's old-org
rule does not match the npm scope, so this stays a deliberate exception.
Consequences: The GitHub org and the npm scope stay split until an npm `codeweb-hq` org exists.
Revisit then: publish `@codeweb-hq/codeweb`, and keep `@ghostlygawd/codeweb` as a deprecated
package that depends on it, so existing installs keep working.

See also (added 2026-11-28 with ADR-0003): the Market kill criteria in `CHARTER.md` count external
configurations by searching for `@ghostlygawd/codeweb`, so a rename also needs the acquisition
ledger's `externalConfigRefs` search to cover both names.

## ADR-0005 — The repository lives in the codeweb-hq organization

Date: 2026-11-28 (recording a move made on 2026-10-31)
Status: accepted
Context: The repository moved from the personal `GhostlyGawd` account to `codeweb-hq/codeweb` on
2026-10-31.
The rationale existed only in a commit body (`89eaa72`) whose session link is private.
Decision: Keep the repository, its release workflow and its MCP registry identity under
`codeweb-hq`. Commit `89eaa72` gives the reason: `npm publish --provenance` checks `package.json`
`repository.url` against the repository that ran the workflow, and the MCP registry's GitHub OIDC
login grants only `io.github.<owner>/*`. Both would fail from `codeweb-hq` with the old values.
Why an organization rather than the personal account is not recorded.
Consequences: The registry name becomes `io.github.codeweb-hq/codeweb`. On 2026-11-28 it is not
live yet; the old entry under the personal-account namespace lists 0.15.0 as latest, and
`OPERATOR-ACTIONS.md` §11 covers deprecating it after the new name publishes. The site moved to
`https://codeweb-hq.github.io/codeweb/` (`95d4260`).

## ADR-0006 — Teams is green-lit as a planned hosted service

Date: 2026-11-28 (recording rulings of 2026-08-17 and 2026-11-28)
Status: accepted
Context: The Teams decision lived in charter prose (non-goal 5, amendment A1, ruling R5) and in
reports, with no entry here.
Decision: `CHARTER.md` amendment A1 (2026-08-17, operator) struck non-goal 5: the hosted Teams
build is green-lit, and the distribution trigger (more than 2k weekly downloads or more than 10
external repos) is superseded, not met. The rationale is market timing. The boundary stands:
anything that runs on one laptop against one repo is free forever, and billing lives only in the
hosted service. Ruling R5 (2026-11-28) requires every surface to describe Teams as planned until
a stranger can install it.
Consequences: No surface uses present-tense capability verbs for Teams. The Market kill criteria
do not gate the Teams build, but if they fail on 2027-02-28 all feature work stops for a pivot
review.

## ADR-0007 — codeweb supports Codex as a plugin host

Date: 2026-11-28 (recording a change shipped on 2026-10-02)
Status: accepted
Context: Codex support shipped in 0.16.0 (`7c96cdc`, PR #103) without a recorded rationale or
owner ruling. Skill metadata was first aligned with Codex's schema in `a163f9f` (2026-07-28).
Decision: Codex is a supported host alongside Claude Code. The plugin ships
`.codex-plugin/plugin.json`, a Codex MCP declaration and a bundled coding skill
(`CHANGELOG.md` [0.16.0]). The repo records what shipped but not why. The closest written basis
is the charter's user, "the agent-heavy individual developer working their own repo", which
names no particular agent.
Consequences: The plugin has two manifests to keep in step, `.claude-plugin/` and
`.codex-plugin/`. The Market kill criteria count `.codex/config.toml` references among external
configurations.

## ADR-0008 — The shard layer is deleted

Date: 2026-11-28 (recording a change made on 2026-07-19)
Status: accepted
Context: `scripts/lib/shards.mjs` answered queries from one shard plus a boundary index. The
deletion was recorded in a commit and the changelog, not here.
Decision: Delete the shard layer (`8b6cfd4`, 2026-07-19) on the scale verdict in
`bench/results/scale-typescript.json`: TypeScript `src/` (16,286 symbols) maps in 43 s cold and
4 s memoized, queries answer in about 200 ms on the monolithic graph, and the layer had no
consumers. Git history keeps the code if a 100k-symbol case appears.
Consequences: The product claim that still advertised sharding (F10) and its study hypothesis H7
were withdrawn on 2026-09-02 (`17ea0e2`, charter C9).
