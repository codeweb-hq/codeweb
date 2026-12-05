# Contributing

Run the required verification gate before opening a pull request. Commands below run
from the Codeweb checkout; user-project setup is covered in the [README](README.md).

## Prerequisites and setup

- Node.js ≥ 22 and npm for the product and its tests.
- Python 3 for spec lint, harness tests and evals; the dedicated gate CI uses Python 3.12.
- Git and a POSIX shell for the repository workflow. On Windows, use Git Bash or WSL for `sh` commands.

```sh
git clone https://github.com/codeweb-hq/codeweb.git
cd codeweb
npm ci                    # installs the optional parser tier for broader test coverage
git config core.hooksPath .githooks
sh scripts/check
```

The required gate also runs without optional dependencies; parser-dependent tests then
skip. Keep the optional parser tier installed when working on parser behavior.

## The change loop

1. Read [CHARTER.md](CHARTER.md) for product boundaries and [SPEC.md](SPEC.md) for acceptance criteria.
2. Create a branch. Add a failing regression test before changing product behavior.
3. Run focused tests while editing, for example `node --test tests/overlap.test.mjs`.
4. Regenerate affected site output when changing its authored sources, as described below.
5. Run `sh scripts/check` before opening the pull request. Report any environment skips.

The gate runs spec lint, harness tests, product tests, consistency checks and evals.
`npm test` and `node scripts/check-consistency.mjs` are useful focused checks;
neither replaces the complete gate.

The [harness contract](docs/harness.md) lists operator-owned files, including
`scripts/check`, its protection hooks and `tests/harness/`. Change product code and
product tests outside that protected list; report harness problems to the operator.

## Where to post

- **A bug or a concrete change** goes in [Issues](https://github.com/codeweb-hq/codeweb/issues).
  Include the command you ran, the output you got, and the output you expected.
- **A question, an idea, or a report you want to share** goes in
  [Discussions](https://github.com/codeweb-hq/codeweb/discussions). Release announcements are
  posted there too.
- **A security problem** goes through [`SECURITY.md`](SECURITY.md), never a public issue.

## What CI gates

Each pull request runs these checks:

- the complete suite on Ubuntu with Node 22 and Node 24
- the complete suite on Windows with Node 22
- a no-AST job that verifies the optional tier is optional
- the benchmark smoke test
- the required `sh scripts/check` gate
- `check-consistency` for metadata and claim alignment
- a separate site build and generated-output freshness check
- codeweb's structural self-review of `scripts/`
- `tests/brand-sync.test.mjs`, which checks the visual surfaces

Run `node site/build.mjs` after you change a file under `site/`. See **Brand sync** below for the
visual-surface workflow.

## Where things live

Use the [documentation entry point and ownership map](docs/README.md) to distinguish
current contracts, authored sources, generated output and historical evidence.

`scripts/` pipeline + CLIs · `scripts/lib/` shared logic · `hooks/` Claude Code hooks ·
`bin/` npm bins · `site/` → builds into `docs/` (GitHub Pages) · `editor/vscode-codeweb/`
the extension · `tests/` (see `tests/README.md`) · `reports/` audit paper trail ·
`docs/decisions/` + `docs/specs/` design history.

## Writing style

`tests/copy-density.test.mjs` checks current product, operator, contributor, agent, and site
writing. Use these rules for new and revised prose:

- Keep a paragraph to approximately two sentences and no more than 55 words.
- Put independent facts in a list. Put one fact in each list item.
- Use consistent terms, direct sentences, active voice, and explicit subjects.
- Preserve technical meaning, values, units, conditions, requirements, and safety intent.
- Remove ambiguous pronouns, unnecessary synonyms, vague modifiers, and omitted information.
- State what the product is, what it does, and the measured result. Do not use theatrical
  scene-setting or problem-agitate-solve copy.
- State evidence directly. Link to the data instead of describing the writer's rigor.
- State the intended fact instead of using an “X, not Y” contrast.
- Lead with the outcome. Use read-only, deterministic, and zero-dependency properties where they
  answer a user concern.
- Refer to agents as the reader's plural agents: “your agents … they.”
- Put the outcome first, the number second, and the evidence link third. Keep study terminology
  and study design on the research page.
- Keep external product links out of the conversion path.
- Let `check-consistency` supply and verify tool and language counts.
- Do not claim ASD-STE100 compliance unless the formal compliance workflow passes every gate.

## Brand sync (visual surfaces)

The report UI, the live demo, the screenshots, the README art, and the site are one visual
system. `tests/brand-sync.test.mjs` fails the build when they drift:

- **Tokens** — the report template and `site/tokens.css` must share the core palette; retired
  palettes (the old categorical set, traffic-light severity, the GitHub-dark and crafted-dark
  eras) are banned by hex on every authored surface. One accent (`#C6F24E`); data rides
  luminance ramps, never a second hue.
- **Shapes** — brand SVGs contain no circles, ellipses, or rounded rects; the injected demo
  nav carries no pills.
- **The demo is generated, not hand-kept.** After touching `scripts/report-template.html`,
  regenerate it: `node scripts/build-report.mjs docs/demo/axios.graph.json --out
  docs/demo/index.html --no-md && node site/build.mjs` (discard the `graph.json`
  `meta.generatedAt` churn). The gate byte-compares the demo's embedded style/script against
  the template.
- **Screenshots are stamped.** `assets/screens/.template-stamp` records the template hash the
  screenshots were shot from. A template change fails the gate until you re-shoot from
  `docs/demo/` (and *look at every image*), then run `node scripts/stamp-screens.mjs`.
  The site serves WebP copies of the screenshots: after a re-shoot, run
  `node site/make-screens.mjs` (needs `cwebp`) and `node site/build.mjs`.
- **Captions are receipts.** Every "N symbols … M domains" / "N callers" caption in the README
  and site is checked against `docs/demo/axios.graph.json`. Never type a number the graph
  doesn't contain.

## Releases

Maintainer-run: `.claude/skills/release-tag/SKILL.md` is the runbook (version prep →
`release.yml` publishes the GitHub Release and npm).
