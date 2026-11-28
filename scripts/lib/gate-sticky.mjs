// gate-sticky — keep ONE codeweb gate comment per target on a pull request. The composite Action
// and the self-gate workflow load this file from actions/github-script and pass in its `github`,
// `context` and `core` objects, so the logic is unit-tested here instead of living inline in YAML.
//
// A comment counts as ours only if github-actions[bot] wrote it AND it starts with this target's
// marker: anyone can type the marker into a comment (SEC-16), and a matrix of targets must not
// overwrite each other's review (OPS-06). Comments are read with pagination, so busy PRs with more
// than 100 comments do not get a new gate comment on every push (OPS-15).
//
// Dependency-free on purpose: the Action imports it from a fresh clone of codeweb.

const BOT_LOGIN = 'github-actions[bot]';

// Same spelling as ci-gate's `relative(repo, resolve(repo, target))`, with the root as '.'.
export function normalizeTarget(target) {
  const parts = [];
  for (const part of String(target ?? '').replace(/\\/g, '/').split('/')) {
    if (!part || part === '.') continue;
    if (part === '..' && parts.length && parts[parts.length - 1] !== '..') parts.pop();
    else parts.push(part);
  }
  return parts.join('/') || '.';
}

// Percent-encoding keeps the target from closing the HTML comment (`>` becomes %3E) or adding
// whitespace; slashes stay readable.
export function gateMarker(target) {
  return `<!-- codeweb-gate:target=${encodeURIComponent(normalizeTarget(target)).replace(/%2F/g, '/')} -->`;
}

const shortSha = (sha) => (/^[a-f0-9]{40,64}$/i.test(sha || '') ? sha.slice(0, 7) : null);

function staleBody(marker, target, headSha) {
  const at = shortSha(headSha);
  const where = normalizeTarget(target) === '.' ? '' : ` · \`${normalizeTarget(target).replace(/`/g, '')}\``;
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
export async function syncGateComment({ github, context, core, body, target, headSha, botLogin = BOT_LOGIN }) {
  // Prefer the digest's own marker: ci-gate wrote it from the same target, already normalized.
  const marker = (typeof body === 'string' && body.match(/^<!-- codeweb-gate:target=\S+ -->/)?.[0]) || gateMarker(target);
  const issue = { ...context.repo, issue_number: context.issue.number };
  const comments = await github.paginate(github.rest.issues.listComments, { ...issue, per_page: 100 });
  const mine = comments.find((c) => c.user?.type === 'Bot' && c.user?.login === botLogin &&
    typeof c.body === 'string' && c.body.startsWith(marker));
  if (typeof body !== 'string') {
    if (!mine) { core.info('no gate digest produced and no earlier gate comment — nothing to update'); return 'skipped'; }
    const sha = headSha ?? context.payload?.pull_request?.head?.sha;
    await github.rest.issues.updateComment({ ...context.repo, comment_id: mine.id, body: staleBody(marker, target, sha) });
    return 'marked-stale';
  }
  if (mine) {
    await github.rest.issues.updateComment({ ...context.repo, comment_id: mine.id, body });
    return 'updated';
  }
  await github.rest.issues.createComment({ ...issue, body });
  return 'created';
}
