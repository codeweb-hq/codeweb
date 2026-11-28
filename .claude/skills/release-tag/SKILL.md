---
name: release-tag
description: Cut and publish a codeweb release end-to-end — prep the version/changelog file ecosystem, land it on main, push the vX.Y.Z tag, and let the tag-triggered workflow publish the GitHub Release. Use when asked to "cut a release", "tag a release", "publish vX.Y.Z", "do the release", or "ship version X".
---

# codeweb release runbook

A release is three moves: **prep the files → land on main → push the tag**. The tag push
triggers `.github/workflows/release.yml`, which publishes the GitHub Release server-side
with notes sliced from `CHANGELOG.md` — so the whole flow works from ANY environment,
including ones with no `gh` CLI and no GitHub-release API access (remote agent sessions).

Never commit to `main` directly; never push a tag until its release commit is ON `main`.

## When to cut — don't wait to be asked

Releasing is the DEFAULT next step after user-visible work merges to main, not something
to note for later. The maintainer should never have to say "cut it."

- Feature work merged, CI green, `[Unreleased]` carries user-visible value → cut a
  **minor** the same day. An accumulating `[Unreleased]` section is a smell.
- Fix-only `[Unreleased]` → **patch**.
- A breaking CLI/tool contract → **major** (pre-1.0: minor, with a loud changelog note).
- Docs/CI/site-only changes → don't tag; let them ride along with the next real release.
- Unsure between two bumps? The changelog decides: any `### Added` entry = minor.

After merging a feature PR, finish the job: prep → land → tag → verify, then report the
release URL. Only hold off if the maintainer has said to batch, or main is red.

## 0. Preconditions

- CI green on `main`; working tree clean.
- `npm test` passes locally (the full suite — the count grows release to release; a handful of environment skips are fine: golden-target-absence, optional typescript, engine-fallback inverse).
- `node scripts/check-consistency.mjs` reports OK.
- `CHANGELOG.md` has a meaningful `[Unreleased]` section — that text becomes the release notes.

## 1. Prep the file ecosystem

Preferred (one motion):

```sh
node scripts/release.mjs --minor          # or --patch / --major / --version=X.Y.Z
```

It bumps `package.json`, rolls `[Unreleased]` into `## [X.Y.Z] - <today>` (+ link refs),
version-syncs `plugin.json` / `SKILL.md` / README badge / the mcp-server version literal,
rebuilds the site, and re-runs the consistency check. It never touches git.

**If executing the script is blocked** (some managed environments deny it), make the same
edits by hand with file-editing tools — the script is just these steps:

1. `package.json`: bump `"version"`.
2. `CHANGELOG.md`: retitle `## [Unreleased]` to `## [X.Y.Z] - YYYY-MM-DD`, add a fresh
   empty `## [Unreleased]` above it, and update the link refs at the bottom
   (`[Unreleased]: ...compare/vX.Y.Z...HEAD`, add `[X.Y.Z]: ...compare/vPREV...vX.Y.Z`).
3. Run `node scripts/version-sync.mjs` if runnable; otherwise mirror it: version fields in
   `.claude-plugin/plugin.json` and `skills/codebase-anatomy/SKILL.md`, the README version
   badge, and the hardcoded version literal in `scripts/mcp-server.mjs` (if drifted).
4. `node site/build.mjs` (regenerates `docs/`).
5. `node scripts/check-consistency.mjs` — must be OK before committing.

## 2. Land it on main

Commit on a feature branch, open a PR, let CI (`test` + `consistency` + the codeweb gate)
pass, merge. The release commit must be the one carrying the version bump.

## 3. Tag the release commit

**Path A — you can push tags** (local dev, tokens with full repo write):

```sh
git fetch origin main
git tag -a vX.Y.Z -m "codeweb vX.Y.Z" origin/main   # or the explicit release commit SHA
git push origin vX.Y.Z
```

The tag must point at a commit that CONTAINS `.github/workflows/release.yml` — tag-push
runs use the workflow file at the tagged commit, not at main.

**Path B — tag push denied** (remote agent sessions: push access is scoped to the
designated branch, so `refs/tags/*` gets HTTP 403; retrying is pointless — it's policy,
not network): dispatch the `release` workflow on `main` instead. It creates the tag
server-side on the version-bump commit (see the rules below), then publishes **in the same
run** (a GITHUB_TOKEN-pushed tag never re-triggers the tag-push path — GitHub's recursion
guard).

- UI: Actions → release → "Run workflow" on `main` (version input optional — defaults to
  `package.json`).
- GitHub MCP: `actions_run_trigger` with `workflow_file: release.yml`, `ref: main`.

Rules the workflow enforces on both paths:

- The full CI (`ci` and `check` push runs) must be green for the release commit. The run waits
  while they finish and fails on any red, cancelled, or missing run.
- If the tag does not exist yet, the run releases the commit that set `package.json` to the
  version. It walks back from the dispatched ref along first parents, past later commits that
  kept the version (including bot commits like the ledger and the site stamp, which CI never
  runs on), and tags that commit. So dispatching on `main` works even when its tip is a bot
  commit.
- If the tag already exists, the run releases the tag's commit, not the dispatched ref.
- The version must match `package.json` at the release commit (mismatch fails the run).
- Latest only moves forward. Re-releasing an older version (a notes repair, or a patch on an
  older line) publishes it to npm as `latest-X.Y` and to GitHub without the Latest badge.
- Release runs never overlap. A second run waits for the first to finish.
- A hyphenated version (`v1.0.0-rc.1`) publishes as a GitHub prerelease and to the npm `next`
  dist-tag, never `latest`, and does not move the site's version stamp.
- Order: draft GitHub Release, attach the `.vsix`, `npm publish` (trusted publishing, no
  token), verify `npm view` serves the version, mark the release Latest, then stamp
  `site/data/published-version.json`, rebuild `docs/` and push it to `main` (Pages rebuilds).
  Any failure leaves the release a draft and the run red.

## 4. Verify

- The `release` workflow run goes green (Actions tab, or `actions_list` over MCP). All three
  jobs (`gate`, `publish`, `site`) must pass; `site` is skipped for prereleases.
- `npm view @ghostlygawd/codeweb@X.Y.Z version` prints `X.Y.Z`.
- The Release exists and is not a draft: https://github.com/codeweb-hq/codeweb/releases/tag/vX.Y.Z
  (over MCP: `get_release_by_tag`). Notes should read as the CHANGELOG section, not a
  fallback pointer.
- `main` has a `site: advertise published vX.Y.Z` commit, and the live footer says `vX.Y.Z`.

The workflow is idempotent. Re-running it (or re-pushing the tag) re-syncs the notes, skips an
npm version that is already published, and re-checks every step.

## Rollback

```sh
git push origin --delete vX.Y.Z     # remove the tag
```

Delete the GitHub Release from the releases page (or API) if it was published. Fix, then
re-prep/re-tag. Never move a tag that others may have fetched — cut a patch release instead.

## Environment variants

- **Remote / gh-less, branch-scoped push** (managed agent sessions): use Path B
  (workflow_dispatch). Everything else — prep, PR, verify — works unchanged. If script
  execution is also blocked, use the manual file-edit equivalent in step 1.
- **Remote / gh-less, full push access** (plain CI, deploy keys): Path A; publishing
  still happens server-side in the workflow.
- **Local with `gh`**: Path A; `gh release view vX.Y.Z` is a convenient verify. Do not
  create the release by hand with `gh release create`: that makes it public and Latest
  before npm has the version, which is how 0.16.1 split. The workflow demotes such a
  release to a draft until npm verifies.
