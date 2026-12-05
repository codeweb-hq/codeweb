# CI regression gate

The gate fails a pull request when an edit introduces one of these structural regressions:

- a **new dependency cycle**
- a **new duplication finding**
- an **existing non-exported symbol that becomes an orphan with no mapped callers**

Exported symbols are exempt from the pull-request gate. The edit simulation and post-edit hook
also flag exported symbols as `check: call-caller-preflight`. The gate runs the same verdict as
`scripts/diff.mjs` on each pull request.

These checks cover the mapped graph, not all runtime
dependencies. Diff responses report `analysis.checks`: a skipped check is not a
pass. Refresh drops overlap evidence and leaves duplication unevaluated; a full pipeline
rebuild includes overlap analysis. Structural green does not establish behavioral correctness.

Completeness is scoped to the change. A known extraction limit makes the gate inconclusive
(exit 2) only when it is new in the head, sits in a changed file (either snapshot), or sits in a
changed symbol or one of its mapped callers and callees. The comment names those locations.

Limits present in both snapshots outside the change are listed under
**Pre-existing analysis limits (not blocking)**. Limits in generated or vendored files never block.

A dropped call (`ambiguous-call-target`, `unresolved-identifier`, `unresolved-import`) is a recall
limit while it persists outside the changed symbols, even in a changed file. One the change adds, removes or touches inside a changed symbol blocks, because the
gate cannot see that call.

Set `--on-incomplete fail` (or `CODEWEB_ON_INCOMPLETE=fail`) to make pre-existing limits block too.
See [analysis completeness](cli.md#known-incomplete-extraction).

## Add it to your repo

`.github/workflows/codeweb-gate.yml`:

```yaml
name: codeweb gate
on: pull_request
permissions:
  contents: read
  pull-requests: write            # only needed for `comment: true` below
jobs:
  gate:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
        with:
          fetch-depth: 0          # required — the gate diffs against the PR base sha
      - uses: codeweb-hq/codeweb/.github/actions/codeweb-gate@v0.16.1
        with:
          target: src             # subdirectory to analyze (default: .)
          comment: true           # post the structural review as a sticky PR comment
          history: true           # keep a cross-PR trend line in the comment (Actions cache)
```

`fetch-depth: 0` is **required**: the gate materializes the PR base commit to build the "before"
graph, so the full history must be present.

**Pin the action to a release tag** (`@v0.16.1`-style, as above) or a commit sha, not `@main`: a
moving ref can change your gate's verdict semantics under you.

That one pin covers everything. The runner downloads the codeweb repository at the ref in your
`uses:` line, and the Action runs the gate from that download. It clones nothing at run time.

Action releases up to v0.16.1 still clone codeweb `main` unless you also set `codeweb-ref` to the same tag.
On those releases, add that input with the tag you pin.

`codeweb-ref` is a deprecated override. Leave it unset. If you set it to a branch, tag, or commit
sha, the Action clones codeweb at that ref and runs that code instead, and the job log shows a
warning, because the Action pin no longer covers the code that runs.

**Node:** the gate needs Node 22 or newer. The Action uses the job's Node when it is 22 or newer,
and leaves it alone.

If the job has no Node, or an older one, the Action installs Node 22 with `actions/setup-node`
and logs a notice. Later steps in the same job then also run on Node 22. To avoid that, set up
Node 22+ before the gate, or run the gate in its own job as the example does.

**Monorepos:** the gate analyzes one `target` per invocation. Gate several packages with a
matrix — each package gets its own verdict, comment, and (with `history: true`) its own trend:

```yaml
    strategy:
      matrix:
        target: [packages/api, packages/web]
    steps:
      - uses: actions/checkout@v4
        with: { fetch-depth: 0 }
      - uses: codeweb-hq/codeweb/.github/actions/codeweb-gate@v0.16.1
        with:
          target: ${{ matrix.target }}
```

## The gate as a reviewer (`comment: true`)

With `comment: true`, the action posts a **structural review digest** and updates the same sticky
comment after each run. The digest shows changes to nodes, edges, names, cross-domain coupling,
cycles, and duplication findings.

Each target gets its own comment, so matrix legs never overwrite each other. The header names the
target and the pull request's head commit.

The action only edits a comment that `github-actions[bot]` wrote for the same target. A comment
anyone else posts, even one that copies the marker, is left alone.

If the gate stops before it writes a review, the action replaces the old review with a notice that
names the commit, so a green verdict never sits beside a red check.

The digest also identifies each blocker and gives the local reproduction command. Reviewers can
inspect the pull request's blast radius without installing codeweb.

Findings include source locations, bounded duplication evidence and confidence when available,
and investigation steps. With GitHub context, clean checkouts link to the checked-out commit and include
the configured target subdirectory. Dirty checkouts or a HEAD change during analysis fall back to
file-and-line locations, so a link cannot imply uncommitted code exists in that commit.

Local digests without GitHub context also use plain locations. Large finding
lists, cycle members, and duplication sites show explicit omitted counts.

The comment also states the analysis limits: a passing structural gate does not establish
behavioral correctness, and no mapped callers does not prove a symbol is unused. Check entry
points and dynamic dispatch before removing code, and run the relevant tests.

- Requires `permissions: pull-requests: write` in the calling workflow (shown above) and a
  `pull_request` event. Without either, the comment is skipped with a warning and the **check
  verdict still enforces** — fork PRs with a read-only token degrade gracefully.
- The comment posts **before** the verdict fails the job, so a blocking regression always
  arrives with its explanation.
- The footer ends with the attribution line. On a passing verdict it also carries a sponsor link
  and can carry one line about the planned codeweb Teams service. A failing or inconclusive verdict
  carries neither. Set `promo: false` to drop both asks; the input sets
  `CODEWEB_NO_PROMO=1` for the gate, which is the same switch the CLI reads. The attribution
  line stays either way.

## What it does

1. Builds the **after** graph from the PR head (the checked-out working tree).
2. Builds the **before** graph from the PR base — checked out read-only into an ephemeral git
   worktree, so your tree is never touched.
3. Runs the `diff` regression gate. **Exit 1** (PR fails) on a regression, **exit 0** otherwise.

Git filter drivers, including git-lfs, are disabled when codeweb reads history, so LFS-tracked
sources map as pointer files. Repository hooks and `core.fsmonitor` do not run either.

Pure removals never trip the gate — deleting code, cycles, or duplication is an improvement. A
brand-new uncalled function is reported but does not fail the build (agents add functions before
wiring them).

## Run it locally

From the project directory, use the installed package:

```sh
npx -y @ghostlygawd/codeweb@0.16.0 gate --base origin/main --target src
```

`--base` is any git ref (a branch, tag, or sha) to compare the current working tree against.


A source checkout can run `node scripts/ci-gate.mjs` with the same options.
A passing gate means only that the named structural rules found no regression. It does not prove runtime correctness or complete analysis of dynamic calls.

## Start with report-only checks

Use report-only mode to inspect findings before you enable blocking:

```sh
npx -y @ghostlygawd/codeweb@0.16.0 gate --base origin/main --target src --report-only
```

The structural verdict and Markdown digest keep the regression finding. A completed regression changes from exit 1 to exit 0 in report-only mode.

Report-only also relaxes an inconclusive result whose only cause is pre-existing limits under `--on-incomplete fail`. A limit new in the change or inside it still exits 2.
Missing refs, failed graph builds, usage errors, and interrupted analysis still fail. Blocking remains the default.

For the Action, add `report-only: true` under `with:`. Use an Action ref that contains this option; earlier releases do not support it.

The Action's `on-incomplete` input (`warn` by default, or `fail`) selects the same control as `--on-incomplete`.
The Action keeps the original gate exit code in its `verdict-code` output: 0 for clean, 1 for regression, and 2 for setup or analysis error.

## Check setup before the first query

Run these commands from your project directory:

```sh
npx -y @ghostlygawd/codeweb@0.16.0 setup --client cursor
npx -y @ghostlygawd/codeweb@0.16.0 .
npx -y @ghostlygawd/codeweb@0.16.0 doctor --client cursor --config .cursor/mcp.json --json
```

`setup` prints a recipe without writing configuration. Choose `claude`, `cursor`, `windsurf`, `gemini`, or `codex`; merge the printed server entry into the named file and keep existing entries.
To remove the setup, remove only the `codeweb` server entry that you added.

`doctor` checks Node, the installed local MCP server, graph presence, and recorded source freshness. Its JSON lists named `pass`, `fail`, or `unknown` checks and an `ok` result.
Required failures or unverified freshness return exit 2. A successful local check returns exit 0; editor connection always remains unverified.

The optional `--client` and `--config` flags must be used together. Diagnostics inspect only that supplied file, never execute its command, and never print its values.
The Codex check supports the basic TOML recipe from `setup`. Other TOML forms can return `unknown`; this means the check cannot verify that syntax.

### Prove a caller query

Use a small source file, such as `src/example.js`:

```js
export function add(a, b) { return a + b; }
export function twice(x) { return add(x, x); }
```

Build its map with `npx -y @ghostlygawd/codeweb@0.16.0 src --out-dir .codeweb`, then ask your connected agent to call `codeweb_callers` with `{"symbol":"add"}`.
The result must name `twice` as a caller. This query checks the editor connection and the map answer; the local doctor handshake alone cannot check the editor connection.
