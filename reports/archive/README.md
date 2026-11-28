# reports/archive/

Superseded working documents taken out of the tree on 2026-11-28 (ADR-0003 in `DECISIONS.md`).
Nothing is lost: each row names the last commit that holds the file, and the command prints it.
To restore a file, run `git checkout <sha> -- <path>`. Code comments that cite a finding by file
name, such as "ERRORS.md #3" or "AI-IDEAS Idea 3", resolve through this table.

| Path | Summary | Why it left the tree | Last commit | Read it |
| --- | --- | --- | --- | --- |
| `reports/AUDIT-STATUS.md` | Audit implementation status inventory, 2026-09-14. | Status inventory; the register in `reports/README.md` replaces it, and the work it called uncommitted shipped in 0.15.0. | `2902e49` | `git show 2902e49:reports/AUDIT-STATUS.md` |
| `reports/INDEX.md` | Index of the two July 2026 conductor runs (Spring Cleaning, All Build Goal Prompts). | Index of removed reports; the register replaces it. | `ff23bbb` | `git show ff23bbb:reports/INDEX.md` |
| `reports/PLAN.md` | Product deep-dive and sequenced improvement plan, 2026-08-16. | Plan; superseded by charter ruling R1 and the Market kill criteria. Its Teams gate was struck by amendment A1. | `e9da328` | `git show e9da328:reports/PLAN.md` |
| `reports/SPEC.md` | Spec-stage null report from the blocked first build run, 2026-07-26. | Null report; the root `SPEC.md` replaced it the same week. | `d06e1ef` | `git show d06e1ef:reports/SPEC.md` |
| `reports/BUILDLOG.md` | Build session log against `SPEC.md`, July to August 2026. | Build log; the commits it lists carry the content. | `f041e77` | `git show f041e77:reports/BUILDLOG.md` |
| `reports/FIXLOG.md` | Fix log for the July clarity, cleanup and harness batches. | Fix log; the commits it lists carry the content. | `1174be7` | `git show 1174be7:reports/FIXLOG.md` |
| `reports/SHIP-GATE.md` | Ship gate go/no-go run after the harness install, 2026-07-27. | Finished checklist for a past release. | `64f9b50` | `git show 64f9b50:reports/SHIP-GATE.md` |
| `reports/CHECKOUT.md` | Checkout and payment audit, 2026-07-23 (null verdict). | Scan superseded: `.github/FUNDING.yml` and the support page exist, and Teams has no checkout (ruling R5). | `cf68b72` | `git show cf68b72:reports/CHECKOUT.md` |
| `reports/DEBT.md` | Tech debt map (Spring Cleaning stage 3), 2026-07-26. | Scan whose fixes landed in merges `ff23bbb` and `1174be7`; code comments cite its finding IDs (D1, D3a). | `ff23bbb` | `git show ff23bbb:reports/DEBT.md` |
| `reports/HOTSPOTS.md` | Git hotspot mining (Spring Cleaning stage 4), 2026-07-26. | Scan whose follow-ups landed with the Spring Cleaning merges. | `ff23bbb` | `git show ff23bbb:reports/HOTSPOTS.md` |
| `reports/PRUNE.md` | Deletion audit (Spring Cleaning stage 1), 2026-07-26. | Scan whose deletions landed with the Spring Cleaning merges. | `ff23bbb` | `git show ff23bbb:reports/PRUNE.md` |
| `reports/SIMPLIFY.md` | Simplification pass (Spring Cleaning stage 2), 2026-07-26. | Scan whose changes landed with the Spring Cleaning merges. | `ff23bbb` | `git show ff23bbb:reports/SIMPLIFY.md` |
| `reports/API.md` | MCP and CLI contract review, 2026-07-24. | Scan implemented per the July fix log; code and tests cite its finding IDs (F2, F9, F10). | `cf68b72` | `git show cf68b72:reports/API.md` |
| `reports/CLI.md` | CLI UX audit, 2026-07-24. | Scan implemented per the July fix log; code and tests cite its section numbers. | `cf68b72` | `git show cf68b72:reports/CLI.md` |
| `reports/COPY.md` | Copy and voice audit, 2026-07-24. | Scan implemented per the July fix log; charter rulings R4 and R5 now govern copy. | `cf68b72` | `git show cf68b72:reports/COPY.md` |
| `reports/DOCS.md` | Documentation audit, 2026-07-24. | Scan implemented per the July fix log; the 2026-09-14 documentation audit followed it. | `cf68b72` | `git show cf68b72:reports/DOCS.md` |
| `reports/ERRORS.md` | Error-message audit, 2026-07-24. | Scan implemented per the July fix log; code cites its finding numbers. | `cf68b72` | `git show cf68b72:reports/ERRORS.md` |
| `reports/MICROCOPY.md` | Report, editor and CLI microcopy audit, 2026-07-24. | Scan implemented per the July fix log. | `cf68b72` | `git show cf68b72:reports/MICROCOPY.md` |
| `reports/COMPREHENSION.md` | Cold-reader comprehension audit of the public pages, 2026-07-24. | Scan implemented per the July fix log; its proposed copy quotes the oracle receipt that ruling R4 withdrew. | `cf68b72` | `git show cf68b72:reports/COMPREHENSION.md` |
| `reports/ACTIVATION.md` | Activation and first-win audit, 2026-07-23. | Growth scan; its fixes shipped in the July batches and charter ruling R1 now sets priorities. | `cf68b72` | `git show cf68b72:reports/ACTIVATION.md` |
| `reports/AI-IDEAS.md` | AI opportunity scan, 2026-07-23. | Growth scan; ideas 1, 3 and 4 shipped (`commands/apply.md`, `narrate.md`, `pitch.md` cite them by number), the rest are parked in `docs/proposals/ai-spend-gated.md`, and its bench-cost premise was ruled invented (charter C7). | `cf68b72` | `git show cf68b72:reports/AI-IDEAS.md` |
| `reports/FORMS.md` | Input validation audit of the CLI and MCP surfaces, 2026-07-23. | Scan implemented; `tests/forms-validation.test.mjs` pins its findings F1 to F14. | `cf68b72` | `git show cf68b72:reports/FORMS.md` |
| `reports/PROOF.md` | Social proof and credibility audit, 2026-07-23. | Growth scan; its proof strip leads with the oracle receipt that ruling R4 withdrew. | `95d4260` | `git show 95d4260:reports/PROOF.md` |
| `reports/docs-structure-2026-09-14/` | Documentation and repository-structure audit with fix log and evidence (35 files), 2026-09-14. | Finished audit; all seven findings were verified and shipped in 0.15.0. List its files with `git ls-tree -r --name-only 2902e49 reports/docs-structure-2026-09-14/`. | `2902e49` | `git show 2902e49:reports/docs-structure-2026-09-14/README.md` |
