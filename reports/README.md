# reports/

Reports are records, not plans. Each one describes what an audit, build session or outreach
sweep found on its date. Current rules live in `CHARTER.md`, current acceptance criteria in
`SPEC.md`, and decisions in `DECISIONS.md` or `docs/decisions/`. Where a report disagrees with
those, they govern.

## Rules for this directory

1. A new report file needs a dated owner ruling first. Record the ruling as an ADR in
   `DECISIONS.md` or a file under `docs/decisions/`, then add the report to the register below
   with that ruling in its last column. An agent may not add a report on its own initiative.
   ADR-0003 is the ruling only for the records kept on 2026-11-28; a later report cites its own.
   `tests/records.test.mjs` fails when a file or folder under `reports/` has no register row, when
   a row cites a ruling that does not exist, or when a new row cites ADR-0003.
2. A report does not set direction. A recommendation in a report becomes work only through a
   charter ruling, a SPEC criterion or an ADR.
3. When a report is found to contradict the charter or the live state, correct it with a dated
   correction note at the top, or take it out of the tree. Superseded working documents (plans,
   indexes, status inventories, finished checklists, fix and build logs, scans that the charter or
   later work superseded) leave the tree. Each one gets a row in
   [`archive/README.md`](archive/README.md) with its last commit and the `git show` command that
   prints it. Update every link to the old path in the same change.
4. Do not remove a report that the charter, `SPEC.md`, a test, the site build, the README or a kept
   document links to without updating that reference. `tests/records.test.mjs` fails when a
   report is deleted without an archive row, or when a kept file links to a removed path or to a
   missing file under `reports/`.

ADR-0003 in `DECISIONS.md` records these rules and the 2026-11-28 reconciliation.

## Register

Status values: **record** (dated findings, still accurate as a record), **corrected** (carries a
dated correction note at the top), and **live** (a status document that is kept current). Removed
reports are listed in [`archive/README.md`](archive/README.md), not here. "Cited by" lists the
tests, site pages and governing documents that depend on the file; code comments that cite a
finding ID are not listed.

| Record | Date | Kind | Status | Cited by | Ruling |
| --- | --- | --- | --- | --- | --- |
| [IMPROVEMENTS.md](IMPROVEMENTS.md) | 2026-07-21 | Performance and quality audit, round 2 | record | `docs/specs/round2-*.md` | ADR-0003 |
| [COMPETITIVE.md](COMPETITIVE.md) | 2026-07-23 | Competitive scan | corrected (C6, R4) | `CHARTER.md`, site compare and pricing pages, `tests/boundary-pricing.test.mjs` | ADR-0003 |
| [CRO.md](CRO.md) | 2026-07-23 | Growth audit | record | `OPERATOR-ACTIONS.md` | ADR-0003 |
| [FUNNEL.md](FUNNEL.md) | 2026-07-23 | Growth audit | record | `OPERATOR-ACTIONS.md` | ADR-0003 |
| [RETENTION.md](RETENTION.md) | 2026-07-23 | Growth audit | record | `OPERATOR-ACTIONS.md` | ADR-0003 |
| [REVENUE.md](REVENUE.md) | 2026-07-23 | Monetization audit | corrected (C7, A1, R5) | `CHARTER.md` | ADR-0003 |
| [SEO.md](SEO.md) | 2026-07-23 | Growth audit | record | `OPERATOR-ACTIONS.md` | ADR-0003 |
| [SCAFFOLD.md](SCAFFOLD.md) | 2026-07-26 | Harness install record | record | `CHARTER.md`, `DECISIONS.md` ADR-0001 | ADR-0003 |
| [LAUNCH-KIT.md](LAUNCH-KIT.md) | 2026-08-17 | Launch plan | corrected (R1, R4, A1) | `tests/preregistration-count.test.mjs` | ADR-0003 |
| [launch/](launch/README.md) | 2026-09-02 | Launch drafts and receipts | corrected (R1, R4, R5) | `tests/launch-drafts.test.mjs`, `OPERATOR-ACTIONS.md` | ADR-0003 |
| [submissions/](submissions/README.md) | 2026-09-02 | Directory and registry status | live, rows re-checked 2026-11-28 | `OPERATOR-ACTIONS.md` | ADR-0003 |
| [evidence-reconciliation-integration/](evidence-reconciliation-integration/README.md) | 2026-09-22 | Integration verification | record | `docs/specs/evidence-reconciliation.md` | ADR-0003 |
| [static-usage-p05-2026-10-01/](static-usage-p05-2026-10-01/README.md) | 2026-10-01 | Verification record | record | | ADR-0003 |

The July 18 and July 20 product reviews and the July 21 performance review are dated records in
`docs/`. Files inside a report folder belong to that report and record the tree as it was on the
report's date.
