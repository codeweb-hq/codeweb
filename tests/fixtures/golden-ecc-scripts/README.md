# golden-ecc-scripts fixture

Default target of `tests/golden-ecc-scripts.test.mjs`. It was written for this repo and copies no
code from ecc. Only the directory layout and the file name `discord/ecc-bot.mjs` follow the ecc
plugin scripts tree where the false `log` super-hub was found.

It models the bug's ingredients:

- `lib/utils.mjs`: the genuine shared `log` hub, called by its own helpers and imported by `tasks/*`.
- `discord/ecc-bot.mjs`: a file with its own local `log` (the original false hub, indeg 127 in the
  real tree), called by three in-file functions and once at module scope. It also has method calls
  (`logger.log()`, `console.log()`) that must never wire to a top-level `log`.
- `hooks/*`, `installer/*`, `reporting/report.mjs`: five more files that each define `log`, so the
  bare name is ambiguous across the project.
- `commands/*`: 24 bare `log()` calls with no definition or import in scope. The fixed extractor
  drops them as ambiguous. With `CODEWEB_LEGACY_FALLBACK=1` they are wired to the first `log`
  (`discord/ecc-bot.mjs:log`), which brings back the super-hub: in-degree 4 rises to 28.

The code is never executed. Keep it small and deterministic: the test's thresholds assume these
counts.
