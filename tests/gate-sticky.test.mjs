// gate-sticky — the sticky PR comment logic the composite Action and the self-gate workflow run
// through actions/github-script (T1.7: SEC-16, OPS-15, OPS-06). The GitHub client is a fake with
// real pagination, so these tests exercise the same calls the Action makes.

import './helpers.mjs'; // T1.6 R7: the suite's shared temp HOME (never the real ~/.codeweb)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { syncGateComment, gateMarker } from '../scripts/lib/gate-sticky.mjs';

const BOT = { login: 'github-actions[bot]', type: 'Bot' };
const HUMAN = { login: 'mallory', type: 'User' };
const HEAD = 'd'.repeat(40);

function fakeGitHub(comments) {
  const calls = { created: [], updated: [] };
  const listComments = async ({ page = 1, per_page = 30 }) => ({ data: comments.slice((page - 1) * per_page, page * per_page) });
  const github = {
    rest: { issues: {
      listComments,
      createComment: async ({ body }) => { calls.created.push(body); return { data: { id: 9999 } }; },
      updateComment: async ({ comment_id, body }) => { calls.updated.push({ comment_id, body }); return { data: {} }; },
    } },
    // Mirrors octokit's paginate: follow pages until a short page.
    paginate: async (fn, params) => {
      const all = [];
      for (let page = 1; ; page++) {
        const { data } = await fn({ ...params, page });
        all.push(...data);
        if (data.length < (params.per_page || 30)) return all;
      }
    },
  };
  return { github, calls };
}
const context = { repo: { owner: 'acme', repo: 'project' }, issue: { number: 7 }, payload: { pull_request: { head: { sha: HEAD } } } };
const core = { info() {}, warning() {} };
const filler = (n) => Array.from({ length: n }, (_, i) => ({ id: i + 1, user: HUMAN, body: `comment ${i}` }));
const digest = (target) => `${gateMarker(target)}\n## codeweb gate — ✅ no structural regressions\n`;

test('t1_7 SEC-16: a human comment carrying the marker is never edited; the bot posts its own', async () => {
  const marker = gateMarker('packages/api');
  const { github, calls } = fakeGitHub([{ id: 1, user: HUMAN, body: `${marker}\nimpostor` }]);
  const result = await syncGateComment({ github, context, core, body: digest('packages/api'), target: 'packages/api' });
  assert.equal(result, 'created');
  assert.deepEqual(calls.updated, []);
  assert.equal(calls.created.length, 1);
});

test('t1_7 OPS-15: the bot comment is found past the first 100 comments (pagination)', async () => {
  const comments = [...filler(150), { id: 151, user: BOT, body: digest('packages/api') }];
  const { github, calls } = fakeGitHub(comments);
  const result = await syncGateComment({ github, context, core, body: digest('packages/api'), target: 'packages/api' });
  assert.equal(result, 'updated');
  assert.deepEqual(calls.created, [], 'no duplicate comment on a busy PR');
  assert.equal(calls.updated[0].comment_id, 151);
});

test('t1_7 OPS-06: matrix legs update only their own target comment', async () => {
  const comments = [{ id: 1, user: BOT, body: digest('packages/web') }, { id: 2, user: BOT, body: digest('packages/api') }];
  const { github, calls } = fakeGitHub(comments);
  await syncGateComment({ github, context, core, body: digest('packages/api'), target: 'packages/api/' });
  assert.deepEqual(calls.updated.map((u) => u.comment_id), [2]);
  const fresh = fakeGitHub([{ id: 1, user: BOT, body: digest('packages/web') }]);
  assert.equal(await syncGateComment({ github: fresh.github, context, core, body: digest('packages/api'), target: 'packages/api' }), 'created');
});

test('t1_7 OPS-15: a missing digest marks the old comment stale and names the head commit', async () => {
  const { github, calls } = fakeGitHub([{ id: 5, user: BOT, body: digest('.') }]);
  const result = await syncGateComment({ github, context, core, body: null, target: '.' });
  assert.equal(result, 'marked-stale');
  const { comment_id, body } = calls.updated[0];
  assert.equal(comment_id, 5);
  assert.ok(body.startsWith(gateMarker('.') + '\n'), 'keeps the marker so the next run finds it');
  assert.match(body, /did not complete/);
  assert.match(body, new RegExp('`' + 'd'.repeat(7) + '`'), 'names the commit');
  assert.doesNotMatch(body, /no structural regressions/, 'the stale verdict is gone');
});

test('t1_7: a missing digest with no earlier comment posts nothing', async () => {
  const { github, calls } = fakeGitHub(filler(3));
  assert.equal(await syncGateComment({ github, context, core, body: null, target: '.' }), 'skipped');
  assert.deepEqual(calls, { created: [], updated: [] });
});

test('t1_7: target spellings normalize to one marker; markers stay HTML-comment safe', () => {
  assert.equal(gateMarker('./packages/api/'), gateMarker('packages/api'));
  assert.equal(gateMarker(''), gateMarker('.'));
  assert.equal(gateMarker(undefined), '<!-- codeweb-gate --><!-- codeweb-gate:target=. -->');
  assert.match(gateMarker('x --> y\n<b>'), /^<!-- codeweb-gate --><!-- codeweb-gate:target=[^\s<>]+ -->$/);
});

const LEGACY = '<!-- codeweb-gate -->\n## codeweb gate — ✅ no structural regressions\n';

test('t1_7: an upgraded repo adopts the one bot comment that carries only the legacy marker', async () => {
  const { github, calls } = fakeGitHub([{ id: 1, user: HUMAN, body: LEGACY }, { id: 2, user: BOT, body: LEGACY }]);
  assert.equal(await syncGateComment({ github, context, core, body: digest('src'), target: 'src' }), 'updated');
  assert.deepEqual(calls.updated.map((u) => u.comment_id), [2], 'the bot legacy comment, never the human one');
  assert.deepEqual(calls.created, []);
});

test('t1_7: a stale legacy review is marked stale too, and a current target comment wins over it', async () => {
  const stale = fakeGitHub([{ id: 2, user: BOT, body: LEGACY }]);
  assert.equal(await syncGateComment({ github: stale.github, context, core, body: null, target: '.' }), 'marked-stale');
  assert.equal(stale.calls.updated[0].comment_id, 2);
  const both = fakeGitHub([{ id: 2, user: BOT, body: LEGACY }, { id: 3, user: BOT, body: digest('src') }]);
  await syncGateComment({ github: both.github, context, core, body: digest('src'), target: 'src' });
  assert.deepEqual(both.calls.updated.map((u) => u.comment_id), [3]);
});

test('t1_7: another target never adopts a comment that already names a target', async () => {
  const { github, calls } = fakeGitHub([{ id: 2, user: BOT, body: digest('packages/web') }]);
  assert.equal(await syncGateComment({ github, context, core, body: digest('packages/api'), target: 'packages/api' }), 'created');
  assert.deepEqual(calls.updated, []);
});

test('t1_7: an absolute target gives the stale notice the same marker the digest used', async () => {
  const root = process.platform === 'win32' ? 'D:\\a\\repo' : '/home/runner/work/repo';
  const abs = process.platform === 'win32' ? `${root}\\packages\\api` : `${root}/packages/api`;
  assert.equal(gateMarker(abs, root), gateMarker('packages/api'));
  const { github, calls } = fakeGitHub([{ id: 4, user: BOT, body: digest('packages/api') }]);
  assert.equal(await syncGateComment({ github, context, core, body: null, target: abs, root }), 'marked-stale');
  assert.equal(calls.updated[0].comment_id, 4);
});
