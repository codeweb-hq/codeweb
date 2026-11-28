# Operator actions — the zero-code moves only the account owner can make

Everything below needs GhostlyGawd's credentials (GitHub settings, npm publish rights, search
consoles); none of it is code, and none of it can be done from a PR. The growth audits
(`reports/SEO.md`, `reports/FUNNEL.md`, `reports/CRO.md`, `reports/RETENTION.md`) rank the first item as worth more traffic than
every code change combined.

## 0. npm trusted publishing, then republish 0.16.1 (2026-11-28 · blocks every release)

The 0.16.1 publish failed with `E404 Not Found - PUT https://registry.npmjs.org/@ghostlygawd%2fcodeweb`
(run 41243649367). The `NPM_TOKEN` secret had expired: npm caps write tokens at 90 days. The
GitHub Release went out, npm still serves 0.16.0, and every later release would fail the same way
(audit finding OPS-10).

`release.yml` no longer reads a token. It publishes through npm trusted publishing: the job's
GitHub OIDC token is exchanged for a short-lived publish credential, and provenance is signed
automatically. npm has to be told which workflow it trusts. Only the npm account that owns the
`@ghostlygawd` scope can do that.

**Before you start:** the release workflow change (task T0.1) must be merged to `main`. A
dispatched run uses the workflow file from the ref you dispatch on, so dispatching before the
merge runs the old token-based workflow and fails again.

**Do Step 2 right after Step 1.** npm expires a trusted publisher that has no successful publish
within 2 days of saving it. npm also does not validate the values when you save, so the first
publish is the only test.

### Step 1. Add the trusted publisher on npmjs.com

1. Sign in at https://www.npmjs.com as `ghostlygawd` (the scope owner). 2FA is required.
2. Open https://www.npmjs.com/package/@ghostlygawd/codeweb/access (package page → **Settings**).
3. Under **Trusted Publisher**, choose **GitHub Actions** and fill in the form exactly:

   | Field | Value |
   | ----- | ----- |
   | Organization or user | `codeweb-hq` |
   | Repository | `codeweb` |
   | Workflow filename | `release.yml` (file name only, no `.github/workflows/` path) |
   | Environment | leave empty |
   | Allowed actions | turn on direct `npm publish` (see the choice below); dist-tag management can stay off |

4. Save the trusted publisher.

**The Allowed actions choice.** Publishers created after 2026-09-03 allow only
`npm stage publish` by default, so you have to pick one of these:

- **Allow direct `npm publish` (recommended, and what the workflow does today).** The release
  goes live as soon as the workflow verifies it. `--tag latest` or `--tag next` sets the
  dist-tag as part of the publish.
- **Keep stage-only.** Every release then waits for a maintainer to approve it on npmjs.com
  with 2FA. The workflow does not support this yet. Ask an agent to switch the publish step to
  `npm stage publish` first, or the run fails at publish.

The values are case-sensitive. They bind to the repo's current home, and the repo moved from the
maintainer's personal account to `codeweb-hq/codeweb`, so a publisher configured for the old owner
would not match.

npm also checks that `package.json` `repository.url` matches the repo exactly. At tag `v0.16.1`
it is `https://github.com/codeweb-hq/codeweb.git`. That should match. npm accepted 0.16.0 with
provenance under the same URL shape (npm normalizes it to `git+https://….git`). But npm's docs
do not say whether the `.git` suffix is tolerated for trusted publishing, so it is not proven.

If the 0.16.1 publish fails with `E422` or a repository mismatch, 0.16.1 cannot be repaired in
place: the tag commit cannot be edited. Ship 0.16.2 instead, with `repository.url` set to exactly
`https://github.com/codeweb-hq/codeweb`.

Trusted publishing works only on GitHub-hosted runners, and the release jobs run on
`ubuntu-latest`.

npm's requirements, from https://docs.npmjs.com/trusted-publishers: npm CLI 11.5.1 or later and
Node 22.14.0 or later. The workflow installs npm 11.21.3 and fails early if Node is older than
22.14.0. Provenance is generated automatically.

### Step 2. Re-dispatch the release for 0.16.1

```sh
gh workflow run release.yml -R codeweb-hq/codeweb --ref main -f version=0.16.1
gh run watch -R codeweb-hq/codeweb \
  "$(gh run list -R codeweb-hq/codeweb --workflow release.yml --limit 1 --json databaseId --jq '.[0].databaseId')"
```

Or use the browser: Actions → **release** → **Run workflow** → branch `main`, version `0.16.1`.

The tag `v0.16.1` already exists, so the run checks out the tag commit (`69f0584`) and packs that
tree. It does not pack the tip of `main` (finding OPS-11). The log line reads
`tag v0.16.1 already exists — releasing its commit 69f0584…`.

What the run does, in order (task T0.2):

1. `gate` waits for the `ci` and `check` push runs on `69f0584` and requires both green. They
   passed on 2026-10-31.
2. `publish` finds the existing v0.16.1 GitHub Release. It is public, but npm lacks 0.16.1, so
   the run demotes it to a draft. Then it attaches the `.vsix`, publishes to npm, waits until
   `npm view` serves 0.16.1, and marks the release public and Latest again.
3. `site` writes `0.16.1` to `site/data/published-version.json`, moves the plugin's npm pin and
   every npx recipe pin (README, `docs/*.md`, the editor lens) to it, rebuilds `docs/`, and pushes
   a `site: advertise published v0.16.1` commit to `main`. That push rebuilds Pages.

Until this run succeeds, the site advertises 0.16.0, the version npm serves.

### Step 3. Verify

```sh
npm view @ghostlygawd/codeweb@0.16.1 version             # 0.16.1
npm view @ghostlygawd/codeweb@0.16.1 dist.attestations   # present (provenance)
npm view @ghostlygawd/codeweb homepage                   # https://codeweb-hq.github.io/codeweb/
npm view @ghostlygawd/codeweb dist-tags.latest           # 0.16.1
```

The `mcp-registry` workflow starts by itself after the release run succeeds. The live start
page's npm quickstart and setup recipes should pin `@ghostlygawd/codeweb@0.16.1`, the README's
npx commands should too, and the footer should say `v0.16.1`.

One thing to know about the provenance. This run is dispatched on `main`, so the signed
statement names the tip of `main` as its source commit, even though the tarball is built from
`69f0584`.

Sigstore binds the statement to the run's OIDC identity, which cannot be pointed at an older
commit. Releases cut by pushing a tag do not have this gap, because there the run's commit is
the tagged commit.

### Step 4. Close the old credential (after Step 3 passes)

1. On the package's **Settings** page, set **Publishing access** to
   **Require two-factor authentication and disallow tokens**. Trusted publishing keeps working;
   long-lived tokens stop working.
2. Revoke the expired token at https://www.npmjs.com/settings/ghostlygawd/tokens.
3. Delete the repo secret: `gh secret delete NPM_TOKEN -R codeweb-hq/codeweb`.

If Step 2 fails at publish with `Unable to authenticate` (`ENEEDAUTH`) or `E404`, npm did not
accept the trusted publisher. The usual causes are a value that differs from the table
(including case), Allowed actions still on stage-only, or a publisher that expired after 2 days
without a publish.

Fix it on npmjs.com, then re-run the same dispatch. The run is safe to repeat.

If a later job fails after npm published (for example the `site` push, or the `npm view` check
timing out), re-run only the failed jobs. Every step is safe to repeat:

```sh
gh run rerun <run-id> --failed -R codeweb-hq/codeweb
```

The run id is in the run's URL, or comes from `gh run list -R codeweb-hq/codeweb --workflow release.yml --limit 1`.

When you protect `main` (section 7 and task T0.7), the `site` job still has to push the version
stamp. Without a way through, the release run ends red after npm has already published.

The ruleset in `.github/rulesets/main.json` lets the GitHub Actions app bypass it for now. That
bypass is broad: any workflow with `contents: write` can push to `main`. Task T5.7 replaces it.

Prefer one of these instead:

- A GitHub App with contents write on this repo only, added to the ruleset bypass list. The
  `site` job mints its token with `actions/create-github-app-token`, so only that job can push.
- A pull-request flow. The `site` job opens a PR with the stamp and rebuilt `docs/`, and you or
  auto-merge merge it once checks pass. Pages then updates on merge, not at publish time.

Either needs a small workflow change (task T5.7). The weekly ledger commit needs the same
decision.

## 1. GitHub repo settings (SEO F1 · two browser steps, once · highest reach)

Session credentials cannot write repository settings. The remote proxy returns HTTP 403, and
the Actions `GITHUB_TOKEN` does not have administration permission.

`.github/repo-settings.json` stores the description, homepage, and topics. The topics include
`mcp`, `mcp-server`, `model-context-protocol`, and twelve more.
`.github/workflows/repo-settings.yml` applies the settings. The workflow needs one credential
that you create in the browser:

1. https://github.com/settings/personal-access-tokens/new → **Fine-grained token** →
   Repository access: *Only select repositories* → `codeweb` → Permissions → Repository →
   **Administration: Read and write**. A short expiration is fine — it's needed once.
2. Repo → **Settings → Secrets and variables → Actions → New repository secret** → name it
   `REPO_SETTINGS_TOKEN`, paste the token.
3. Tell the agent (or Actions → repo-settings → Run workflow yourself). Delete the token
   afterwards if you like; while the secret exists, any merged edit to `repo-settings.json`
   re-applies automatically.

Zero-token alternative: the **About ⚙ gear** on the repo page edits description, website, and
topics in one dialog — paste the values from `.github/repo-settings.json`. (Every top-10 rival
for "mcp call graph codebase" carries 10–20 topics; codeweb currently has zero.)

## 2. MCP registry publish — automated (2026-07-25)

`.github/workflows/mcp-registry.yml` publishes `server.json` to the official registry. GitHub
Actions OIDC proves control of the `io.github.codeweb-hq` namespace, so the workflow does not
need a browser login or secret.

The registry workflow starts after each successful `release` workflow run. It uses `workflow_run` because
events created with `GITHUB_TOKEN` do not start another workflow. You can also start the workflow
manually. The registry first listed version 0.12.0 on 2026-07-25.

Manual fallback, if ever needed:

```
brew install mcp-publisher        # or the release binary from github.com/modelcontextprotocol/registry
mcp-publisher login github        # interactive GitHub auth — proves io.github.codeweb-hq ownership
mcp-publisher publish             # validates + submits server.json
# verify: curl 'https://registry.modelcontextprotocol.io/v0/servers?search=codeweb'
```

## 3. Search engines (SEO F6 · Bing handled · Google needs 3 clicks)

Each site deployment sends the sitemap URLs to Bing, Yandex, and the other IndexNow engines.
`.github/workflows/indexnow.yml` performs this action without an account or secret. The key file
that the build creates proves ownership.

Google does not accept IndexNow requests. It will not find the sitemap through `robots.txt`
either. Crawlers read that file only at the host root (`https://codeweb-hq.github.io/robots.txt`),
and this site lives under `/codeweb/`, so the build's `robots.txt` is never read (UX-22).

Submit the sitemap in Search Console instead. Search Console also adds a dashboard for queries,
impressions, and index status. You must use your Google account:

1. https://search.google.com/search-console → **Add property** → *URL prefix* →
   `https://codeweb-hq.github.io/codeweb/`
2. Verify by **HTML tag** → send the `content="..."` token to an agent (one-line addition to the
   site head template), or use any other method you already have.
3. **Sitemaps** → submit `sitemap.xml`.

Bing Webmaster Tools (optional, dashboard only) can then import the verified Search Console
property in one click.

**Stop publishing the working docs (UX-22, one setting).** Pages serves the whole `docs/`
directory today, so `ROADMAP.md`, dated reviews, `specs/`, `decisions/` and `proposals/` are live
URLs. `.github/workflows/pages.yml` deploys only the built site. It stays inert until you switch
the source.

1. **Settings → Pages → Build and deployment → Source: GitHub Actions**.
2. Run the workflow once: **Actions → pages → Run workflow**.
3. Verify that
   `curl -s -o /dev/null -w "%{http_code}" https://codeweb-hq.github.io/codeweb/proposals/ai-spend-gated.md`
   prints `404`, and that `https://codeweb-hq.github.io/codeweb/` still loads.

## 4. npm publishing, superseded by section 0 (2026-11-28)

This section used to say `NPM_TOKEN` was configured and working. That stopped being true when
the token expired around 2026-10-17, and the 0.16.1 publish failed. Releases now publish through
npm trusted publishing. Section 0 has the one-time setup and the 0.16.1 republish.

Version 0.10.0 added the corrected registry document, category keywords, and the site as the
package homepage.

## 5. Personal email in plugin.json — resolved

`.claude-plugin/plugin.json` now lists the GitHub no-reply address.

## 6. VS Code Marketplace (parked)

Publishing `editor/vscode-codeweb` to the Marketplace stays **parked until you say go**
(standing instruction). The `.vsix` builds in CI; publishing needs a personal Azure DevOps
publisher token.

## 7. Protect `main` with the ruleset (task T0.7, 2026-11-28)

`main` has no protection today (audit findings OPS-08 and QA-08). Red CI has merged, and
commits have gone straight to `main`. The ruleset is ready as code in
`.github/rulesets/main.json`. `.github/rulesets/README.md` explains each rule. Applying it needs
an admin credential, so it is yours to do.

What it enforces on the default branch:

- every change arrives through a pull request (no approving review is required while the
  project has one maintainer; `.github/CODEOWNERS` still requests the owner's review);
- the checks `check`, `ci-required` and `self-gate` must pass (`ci-required` fails unless every
  `ci.yml` job succeeded);
- no force-push and no deletion;
- one bypass, the GitHub Actions app, so the release `site` job and the weekly ledger can still
  push. Read the bypass section of `.github/rulesets/README.md` before you apply it.

**Before you start:** merge the T0.7 change first. The required checks `ci-required` and the
always-on `self-gate` exist only after it lands, and a required check that never reports blocks every
PR.

### Option A. Import it by hand (no token)

1. Download `.github/rulesets/main.json` from `main`.
2. Repo → **Settings → Rules → Rulesets → New ruleset → Import a ruleset**, and pick the file.
3. Review the imported rules and the bypass list, then **Create**.

### Option B. Let `repo-settings.yml` apply it

If the `REPO_SETTINGS_TOKEN` secret exists (section 1), run the workflow:

```sh
gh workflow run repo-settings.yml -R codeweb-hq/codeweb --ref main
```

It creates the ruleset named `main`, or updates it in place if one exists. Later edits to
`.github/rulesets/**` re-apply on merge. Without the secret the step prints a notice and does
nothing.

### Verify

```sh
gh api repos/codeweb-hq/codeweb/rules/branches/main --jq '[.[].type]'
# includes "pull_request" and "required_status_checks"
```

A direct push to `main` from your own account should now fail with a rule violation.

Then check the bypass. GitHub's docs do not confirm that the GitHub Actions app is accepted as a
bypass actor. The ruleset page should list GitHub Actions under bypass.

The next weekly ledger push must land on `main`. If it is refused, the next release's `site`
job will be refused too. Set the ruleset's enforcement to Disabled and ask for the T5.7 fallback
before releasing.

Note for fresh clones: `core.hooksPath` is per-clone. Run
`git config core.hooksPath .githooks` after cloning (CI backstops either way).

## 8. Gate-adoption counter needs a search token (`CODE_SEARCH_TOKEN`, 2026-08-18)

The weekly acquisition ledger records `gateReposExternal` — how many external repos run the gate
Action — because that is charter trigger arm 2, and it is the demand signal for the hosted tier.

The built-in Actions `GITHUB_TOKEN` has not worked for this search. Run 32143218144 recorded
`null`, while the identical query answers 200 from a user token — so the blocker is the
credential, not the query.

The old code hid that: `curl -sf` swallowed the status, making "search refused us" and "zero
adoption" identical silent nulls. The workflow now logs a `::warning::` naming the HTTP status,
but it still cannot record a real number until a usable credential exists:

1. https://github.com/settings/personal-access-tokens/new → **Fine-grained token**. Code search
   needs **no permissions at all** — public repos only, so leave every scope unset.
2. Repo → **Settings → Secrets and variables → Actions → New repository secret** → name it
   `CODE_SEARCH_TOKEN`, paste the token.
3. Actions → *acquisition ledger* → **Run workflow** to record a real count immediately.

Until then the series stays honest — `null` means "not measured", never "zero adoption". The
current true value is 0 external repos (verified by hand on 2026-08-18 with an authenticated
search).

Update 2026-09-02: the built-in token now answers this search — the dispatch at `d3bc53c`
(run 33674790253) recorded `gateReposExternal: 0` as a real integer, no `::warning::`. A
`CODE_SEARCH_TOKEN` is therefore no longer required to keep the series measured, though it stays
the documented fallback if the built-in token starts refusing the query again.

Update 2026-11-28 (T11.2): the same token now also feeds `externalConfigRefs`, one of the two
numbers in `CHARTER.md`'s "Market kill criteria". The rows of 2026-11-16 and 2026-11-23 recorded
`gateReposExternal: null` again.

The ledger job now fails when any demand field is null two weeks running. If the next run goes
red on that step, set `CODE_SEARCH_TOKEN` as above.

## 9. Directory submissions that need your login (2026-09-02)

Three distribution targets cannot be completed without an account, and one is closed for good:

- **glama.ai** — codeweb is auto-indexed and rendering correctly, but the listing is unclaimed,
  which Glama flags as limiting discoverability. Claiming needs a Glama sign-in.
- **hesreallyhim/awesome-claude-code** — recommendations go through a web-UI issue form only; its
  CONTRIBUTING forbids PRs and the `gh` CLI, and requires a human submitter.
- **Anthropic community plugin directory** — both submission forms sit behind an authenticated
  account. `claude plugin validate .` already passes, so the manifest will not bounce.
- **appcypher/awesome-mcp-servers** — archived upstream; GitHub refuses new PRs. Nothing to do.

Everything is already written: field-by-field values and copy-paste descriptions are in
`reports/submissions/README.md`, which also records the targets that are already done
(mcp.directory submitted, punkpeye/awesome-mcp-servers PR #13510 open, official MCP registry
current). Roughly 12 minutes of pasting in total.

## 10. The Show HN post needs your account (2026-09-02)

The v0.14.0 launch posts are written, receipt-bound, and committed in `reports/launch/`. One of
the two channels is already live and one needs you:

- **GitHub Discussions (Announcements)** — **posted**, no action needed. The announcement is on
  the repo itself; the URL is in the discussion list.
- **Show HN** — **needs your login.** https://news.ycombinator.com/submit answers "You have to be
  logged in to submit", there is no API route, and HN's guidelines expect the submitter to be the
  person behind the project (the same reason the awesome-claude-code form above is yours).

**Steps (~3 min).** Everything to paste is in `reports/launch/show-hn.md`:

1. Sign in at https://news.ycombinator.com/login
2. Open https://news.ycombinator.com/submit
3. Title and URL from the draft's front matter, then post the draft's "First comment" as the
   first comment on your own submission.

The draft also carries prepared answers for the three questions the post is most likely to draw
(LSP, grep, business model), and the thread discipline: answer with the receipt, link the
artifact, and if a number does not re-derive, fix the receipt rather than defend the number.

**One thing to know before you post.** The story is **32 pre-registered checks, all 32 pass**, and
every surface now says so — the drafts, the research page, the pre-registration receipt and the
launch kit. The older "32 / 33" framing is gone (corrected 2026-09-02).

The 33rd check (H7, sharded-subgraph query equivalence) measured a feature deliberately deleted in
July (`8b6cfd4`). It is recorded as retired in `bench/results/edit-safety.json` →
`retiredHypotheses`, with its decision source, rather than dropped.

H15, the study's published miss, now passes against its original criterion on the repaired
harness. If someone asks why the number moved, that is the answer, and `bench/preregistration.md`
states it on the page.

The count is now derived from the six receipts by `tests/preregistration-count.test.mjs` on every
gate run, so retiring or adding a hypothesis moves the published surfaces or fails the build —
which is the mechanism whose absence let "33" outlive H7 for six weeks.

## 11. Deprecate the old `io.github.GhostlyGawd/codeweb` registry entries (2026-11-28)

The registry lists codeweb under its old name, `io.github.GhostlyGawd/codeweb`, at 0.12.0 to
0.15.0, and marks 0.15.0 as latest. The workflow's OIDC identity proves only the
`io.github.codeweb-hq` namespace, so it cannot change those entries. Only the GhostlyGawd account
can.

Do this after `io.github.codeweb-hq/codeweb` is live at the current version. Deprecating first
would leave MCP clients with no active listing. The new name needs an npm release whose
`mcpName` is `io.github.codeweb-hq/codeweb`; the mcp-registry workflow publishes it after that
release.

```
mcp-publisher login github        # interactive, signed in as GhostlyGawd
mcp-publisher status --status deprecated --all-versions \
  --message "Moved to io.github.codeweb-hq/codeweb" io.github.GhostlyGawd/codeweb
mcp-publisher logout
# verify: every io.github.GhostlyGawd/codeweb row says deprecated, and codeweb-hq is latest
curl -s 'https://registry.modelcontextprotocol.io/v0/servers?search=codeweb' \
  | jq -c '.servers[] | [.server.name, .server.version, (._meta["io.modelcontextprotocol.registry/official"] | .status, .isLatest)]'
```

Use the mcp-publisher release the workflow pins (v1.8.21, with its sha256 in
`.github/workflows/mcp-registry.yml`); its `status` command is the one shown above.

## 12. Correct the posted v0.14.0 announcement (2026-11-28 · CHARTER R4)

GitHub Discussion #89 (https://github.com/codeweb-hq/codeweb/discussions/89) quotes the
independent-oracle comparison total and "0 disagreements". Ruling R4 withdrew that receipt until
it is re-measured, because it does not reproduce at the current engine. Editing the post needs the
account that wrote it.

1. Open the discussion, choose **Edit** on the first post.
2. Replace the body with the fenced `markdown` block in `reports/launch/github-release-discussion.md`
   (revised 2026-11-28). It drops that table row and says why.
3. Verify: the served page no longer contains the comparison total.
