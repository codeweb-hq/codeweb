# Branch rulesets

Each `*.json` file here is a GitHub repository ruleset in the REST API format
(`POST /repos/{owner}/{repo}/rulesets`). The same file imports by hand in Settings → Rules →
Rulesets → New ruleset → Import a ruleset. `.github/workflows/repo-settings.yml` applies every
file when `REPO_SETTINGS_TOKEN` is set. It looks the ruleset up by its `name` and updates it in
place, or creates it if no repository ruleset has that name. `OPERATOR-ACTIONS.md` §7 has the
steps. Audit findings OPS-08 and QA-08 asked for this protection.

## `main.json`

The ruleset applies to the default branch (`~DEFAULT_BRANCH`). It has four rules.

- `pull_request`. Every change reaches `main` through a pull request. No approving review is
  required, because the project has one maintainer and GitHub does not let you approve your own
  PR. Code-owner review is off for the same reason. With it on, every PR that touches a file in
  `.github/CODEOWNERS` would be unmergeable, and the only way out, an admin bypass, would also let
  red CI merge. CODEOWNERS still requests a review from the owner on those PRs, so the owner is
  notified. Code-owner review turns on once a second maintainer exists (see T12.4 / PRD-20).
- `required_status_checks`. Three checks must pass on the PR head:
  - `check`, the `scripts/check` gate in `check.yml`;
  - `ci-required` in `ci.yml`, which fails unless every other `ci.yml` job succeeded (the test
    matrix, `test-no-ast`, `coverage`, `bench`, `corpus-smoke` and `consistency`);
  - `self-gate`, the structural self-gate in `codeweb-gate.yml`. It runs on every PR and passes at
    once when the PR changes nothing under `scripts/`.
    It is not named `gate` because `release.yml` has a `gate` job reported by the same app, and
    a release run on a PR's head commit would land a second check under that name.

  Each check is pinned to the GitHub Actions app (`integration_id` 15368), so a commit status
  posted by any other app or token under the same name does not satisfy it. Matrix legs are not
  named here, so changing the matrix does not change the ruleset. A new `ci.yml` job joins the
  requirement by being added to `ci-required`'s `needs:`. `tests/main-ruleset.test.mjs` fails
  if a job is missing from that list.
- `non_fast_forward` blocks force-pushes to `main`.
- `deletion` blocks deleting `main`.

## The GitHub Actions bypass, and what it allows

Two workflows push straight to `main` with the built-in `GITHUB_TOKEN`:

- the `site` job of `release.yml` pushes the published-version stamp and the rebuilt `docs/`;
- the weekly `acquisition-ledger.yml` pushes the new ledger row.

The ruleset would reject those pushes, so it lists the GitHub Actions integration (actor id
15368) as a bypass actor with `bypass_mode: always`. The bypass applies to every workflow run in
this repository, not only to those two jobs. Any workflow that holds `contents: write` can push
to `main` without a PR or a passing check. That includes a workflow file added on an unmerged
branch by anyone with write access, because workflows on `push` events run from the branch that
was pushed. Pull requests from forks get a read-only token and cannot use the bypass.

GitHub's docs list `Integration` as a bypass actor type but do not say whether the built-in
GitHub Actions app (15368) is accepted. This has not been tested against the live API. After
you apply the ruleset, open the ruleset's bypass list and check that GitHub Actions appears.
Then watch the next ledger or release `site` push to `main`. If the API rejects the actor, or
the push is refused, use one of the fallbacks below before the next release.

Task T5.7 tracks removing this bypass. The plan is to move the two pushes to a GitHub App token
that is the only bypass actor, or to have them open a pull request instead of pushing.
