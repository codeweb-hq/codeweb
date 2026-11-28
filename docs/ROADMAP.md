# codeweb — Roadmap

**Refreshed 2026-11-28 against `CHARTER.md`: the 2026-11-28 rulings R1 to R7 and the Market kill
criteria.** The latest tagged release is v0.16.1 (2026-10-31). Earlier amendments remain recorded
in the charter.

The four-phase "north-star science program" that previously lived here is retired as the
governing plan (charter C1). Measurement continues as the receipts discipline behind public
claims, not as the roadmap. The archived program, instruments, and results live in `bench/`
and git history.

## Now — remediation inside Next, which ends 2027-02-28

Next is **productize and launch** (operator pick, 2026-08-17). It ends on **2027-02-28**.

Its exit is the charter's Market kill criteria: at least 25 external repositories with the gate
or MCP configured, and at least 5 external issue authors (baseline on 2026-11-28: 0 and 1). If
either is short on the end date, feature work stops for a pivot review. `weekly-vitals.yml`
prints progress every Monday.

Until then the work follows ruling R1's order:

1. **Distribution and false claims.** Withdraw numbers that do not reproduce (R4), describe Teams
   as planned (R5), finish the move to `codeweb-hq/codeweb`, and keep one source for every
   public claim, checked on every surface.
2. **The trust boundary.** Keep MCP arguments from becoming command-line flags, keep graph-named
   reads and MCP paths inside the mapped root, and refuse symlinked workspaces.
3. **A gate that passes on real repositories.** Scope completeness to the change (R2,
   SPEC AC-41), and run the six pinned repositories in CI.
4. **Engine accuracy.** Resolve bare names only with evidence, and count cycles by edges and
   duplication by bodies.

Account actions (npm trusted publishing, branch rulesets, private vulnerability reporting) wait
for the account holder (R6) and are listed in `OPERATOR-ACTIONS.md`. No surface is cut before
the base-rate study measures gate firing rates (R7).

Already delivered inside Next:

- **The free-forever / Teams boundary statement** is published: the contract page and the Teams
  price intent ship on the site (charter, *The boundary: free forever / Teams*).
- **Gate-led positioning.** The deterministic regression gate leads the story, and the map is the
  supporting view, under the headline "See what your AI edits affect."
- **C and C++** ship as native languages under amendment A2. The provenance bar is unchanged
  (`scripts/grammars/PROVENANCE.md`).
- **Releases 0.15.0 to 0.16.1** added bounded diagnostics for unsupported declarations, compact
  typed partial answers, the Codex skill and MCP declaration, and Python `async def` mapping.

Planned, not installable: **the hosted Teams build**, a separate service in a separate
repository, so the local product keeps taking no accounts, no telemetry and no license keys.
Pricing remains intent (CHARTER R5).

Still parked, still gated on an explicit operator go (charter non-goal 7):

- **The measurement batch (P1+P3)** — tool-routing A/B over the tool descriptions, and grading
  the agent fallback path (`docs/proposals/ai-spend-gated.md`).
  *(Correction: these do not cost real API money — charter C7.)*
- **The edit-quality benchmark (H22)** — the one unproven claim leg: does codeweb context
  improve agent edit *correctness* on tasks that genuinely need non-local information?

## Not now

VS Code Marketplace publish *(non-goal 6, re-examined and reaffirmed 2026-08-17)* · resident
daemon · embeddings · paper packaging · new languages before their grammars clear provenance.

## Corrections (2026-11-28)

- Ruling R4 withdrew two numbers from every surface until they are re-measured: the
  blast-radius context-size ratio (its input graph cannot be reproduced) and the
  independent-oracle comparison receipt (it does not reproduce at the current engine). The 44%→74% caller-recall result stays
  only as "v0.9.0 pilot, 4 tasks" until a held-out re-run replaces it.
- This file had gone stale: it called 0.16.0 "release preparation" after 0.16.1 shipped, kept two
  "Now" sections, and carried a broken sentence. `check-consistency` now fails when the roadmap is
  older than the latest release, has more than one "Now", or omits the charter's end date for Next.

## Corrections (2026-08-17)

- The Teams build is no longer parked. Amendment A1 struck charter non-goal 5: the
  >2k downloads/wk · >10-external-repos distribution trigger is **superseded, not met**, and
  the hosted build is green-lit on market timing. The trigger's counters stay instrumented as
  evidence, not as a gate.

## Corrections (2026-07-25)

- The efficiency claim: the v0.9.0 budgeted re-run measured **+0.31 caller recall at similar
  total token cost**; the earlier "−44% tokens" framing did not reproduce under budget parity
  (charter C6).
- "Phase 4 blast-radius pre-flight does not exist yet" was stale: its product half shipped
  (pre-edit hook, sidecar, impact cards); its A/B science never ran (charter C5).
- The premise that agent benchmarks cost real API money was fabricated (charter C7).
