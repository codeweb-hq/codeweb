// gate-sticky — keep ONE codeweb gate comment per target on a pull request. The composite Action
// and the self-gate workflow load this file from actions/github-script and pass in its `github`,
// `context` and `core` objects, so the logic is unit-tested here instead of living inline in YAML.
//
// A comment counts as ours only if github-actions[bot] wrote it AND it starts with this target's
// marker: anyone can type the marker into a comment (SEC-16), and a matrix of targets must not
// overwrite each other's review (OPS-06). Comments are read with pagination, so busy PRs with more
// than 100 comments do not get a new gate comment on every push (OPS-15).
//
// Dependency-free on purpose (Node built-ins only): the Action imports it from its own checkout,
// where no npm install has run.

import { relative, resolve, sep } from 'node:path';

const BOT_LOGIN = 'github-actions[bot]';
// Every digest still starts with the pre-T1.7 marker, because older Action YAML (v0.16.1 and
// earlier) finds its comment with includes(LEGACY_MARKER) and may run against a newer engine.
const LEGACY_MARKER = '<!-- codeweb-gate -->';

// The same computation as ci-gate's `relative(repo, resolve(repo, target))`, with the root as '.'.
// root is the repo root (ci-gate's cwd, GITHUB_WORKSPACE in Actions); it only matters for
// absolute targets, which ci-gate also turns into repo-relative paths.
export function normalizeTarget(target, root = sep) {
  const rel = relative(root, resolve(root, String(target ?? '')));
  return rel.split(sep).join('/') || '.';
}

// Percent-encoding keeps the target from closing the HTML comment (`>` becomes %3E) or adding
// whitespace; slashes stay readable.
export function gateMarker(target, root) {
  return `${LEGACY_MARKER}<!-- codeweb-gate:target=${encodeURIComponent(normalizeTarget(target, root)).replace(/%2F/g, '/')} -->`;
}

const shortSha = (sha) => (/^[a-f0-9]{40,64}$/i.test(sha || '') ? sha.slice(0, 7) : null);

function staleBody(marker, headSha) {
  const at = shortSha(headSha);
  const name = decodeURIComponent(marker.match(/target=(\S+) -->$/)[1]).replace(/[`\u202A-\u202E\u2066-\u2069]/g, '').replace(/\s+/g, ' ');
  const where = name === '.' ? '' : ` · \`${name}\``;
  return [
    marker,
    `## codeweb gate${where} — ⚠ did not complete${at ? ` for \`${at}\`` : ''}`,
    '',
    'The gate stopped before it produced a structural review, so the earlier review was removed: it described an older commit. The job log has the error.',
    '',
  ].join('\n');
}

/**
 * body: the digest ci-gate wrote, or null when it produced none (setup or analysis error).
 * Returns 'created' | 'updated' | 'marked-stale' | 'skipped'. API errors propagate to the caller,
 * which decides how to report them (fork PRs carry a read-only token).
 */
export async function syncGateComment({ github, context, core, body, target, root, headSha, botLogin = BOT_LOGIN }) {
  // Prefer the digest's own marker: ci-gate wrote it from the same target, already normalized.
  const marker = (typeof body === 'string' && body.match(/^<!-- codeweb-gate --><!-- codeweb-gate:target=\S+ -->/)?.[0]) ||
    gateMarker(target, root);
  const issue = { ...context.repo, issue_number: context.issue.number };
  const comments = await github.paginate(github.rest.issues.listComments, { ...issue, per_page: 100 });
  const bots = comments.filter((c) => c.user?.type === 'Bot' && c.user?.login === botLogin && typeof c.body === 'string');
  // A bot comment from before T1.7 has the legacy marker alone on its first line; adopt it so an
  // upgraded repo does not keep an orphaned review beside the new one.
  const mine = bots.find((c) => c.body.startsWith(marker)) ||
    bots.find((c) => c.body.split('\n', 1)[0].trim() === LEGACY_MARKER);
  if (typeof body !== 'string') {
    if (!mine) { core.info('no gate digest produced and no earlier gate comment — nothing to update'); return 'skipped'; }
    const sha = headSha ?? context.payload?.pull_request?.head?.sha;
    await github.rest.issues.updateComment({ ...context.repo, comment_id: mine.id, body: staleBody(marker, sha) });
    return 'marked-stale';
  }
  if (mine) {
    await github.rest.issues.updateComment({ ...context.repo, comment_id: mine.id, body });
    return 'updated';
  }
  await github.rest.issues.createComment({ ...issue, body });
  return 'created';
}
