# Generated public metrics

`npm-downloads.svg` is the npm package-download chart. It is not embedded in the project
README: at its current volume a download chart on the first screen reads as negative social
proof, so it stays here and the live numbers stay on the unlisted `downloads.html` site page.
Its large headline is the total for the latest seven completed days, and its line shows the
completed daily values. The `.github/workflows/acquisition-ledger.yml` workflow reads npm's public downloads API, appends
one weekly aggregate row to `bench/acquisition-ledger.jsonl`, downloads the completed daily
range to a temporary file, and runs:

```bash
node scripts/render-acquisition.mjs /path/to/npm-downloads-range.json
```

The taller chart and large labels are designed to remain readable when GitHub scales the README
for a phone. The SVG contains no user-level data. Its embedded metadata identifies the generator,
capture date, data period, and public source. The seven-day headline is calculated from the daily
range; the weekly ledger remains the historical source for npm, star, fork, and issue snapshots
and is not used as fake multi-point chart data.

The ledger rows also carry the demand fields behind `CHARTER.md`'s "Market kill criteria":
`npmNonReleaseWeek` (the weekly count when no version was published in its window, else null),
`externalConfigRefs` (outside repos that configure codeweb in an MCP config, settings file,
`package.json` or workflow) and `externalIssueAuthors` (distinct outside issue authors). The
weekly vitals run prints progress against the criteria with
`node scripts/render-acquisition.mjs progress`.

Series break: rows that carry `externalIssueAuthors` take `openIssues` from an issues-only
search. Earlier rows used the repository's `open_issues_count`, which counts open pull requests
too, so the two parts of that series are not comparable.
