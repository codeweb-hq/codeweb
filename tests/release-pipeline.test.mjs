// T0.2: the release announces only what it verified. Unit tests for the pure helpers the release
// workflow calls (scripts/release-utils.mjs) and the thin CLI around them
// (scripts/release-steps.mjs). The workflow ordering itself is pinned in workflows.test.mjs.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { PLUGIN_ROOT, runNode, script, tmpDir, cleanup, writeTree, fixtureGitIdentity } from './helpers.mjs';
import {
  npmDistTag, ciVerdict, nextSiteStamp, readPublishedVersion, RELEASE_CI_WORKFLOWS,
} from '../scripts/release-utils.mjs';

// ---- OPS-23: prereleases never move `latest` ------------------------------------------------

test('npmDistTag: a prerelease publishes to next, a stable version to latest', () => {
  assert.equal(npmDistTag('1.0.0-rc.1'), 'next');
  assert.equal(npmDistTag('0.17.0-beta'), 'next');
  assert.equal(npmDistTag('0.16.1'), 'latest');
});

test('release-steps dist-tag prints the tag the publish command passes', () => {
  const rc = runNode(script('release-steps.mjs'), ['dist-tag', '1.0.0-rc.1']);
  assert.equal(rc.status, 0, rc.stderr);
  assert.equal(rc.stdout.trim(), 'next');
  const stable = runNode(script('release-steps.mjs'), ['dist-tag', '0.16.1']);
  assert.equal(stable.stdout.trim(), 'latest');
});

test('release-steps rejects a version that is not semver', () => {
  const r = runNode(script('release-steps.mjs'), ['dist-tag', 'banana']);
  assert.equal(r.status, 2);
  assert.match(r.stderr, /semver/);
});

// ---- OPS-22: release only a commit whose full CI is green -----------------------------------

const ok = { status: 'completed', conclusion: 'success' };
const failed = { status: 'completed', conclusion: 'failure' };
const running = { status: 'in_progress', conclusion: '' };

test('ciVerdict: the release gate reads both the ci and the check workflows', () => {
  assert.deepEqual(RELEASE_CI_WORKFLOWS, ['ci.yml', 'check.yml']);
});

test('ciVerdict: green only when every required workflow has a run and all runs succeeded', () => {
  assert.equal(ciVerdict({ 'ci.yml': [ok], 'check.yml': [ok, ok] }).state, 'green');
});

test('ciVerdict: any failed run is red, even while another run is still going', () => {
  const v = ciVerdict({ 'ci.yml': [ok], 'check.yml': [failed, running] });
  assert.equal(v.state, 'red');
  assert.match(v.reason, /check\.yml/);
  assert.match(v.reason, /failure/);
});

test('ciVerdict: cancelled and skipped runs are not green', () => {
  assert.equal(ciVerdict({ 'ci.yml': [{ status: 'completed', conclusion: 'cancelled' }], 'check.yml': [ok] }).state, 'red');
  assert.equal(ciVerdict({ 'ci.yml': [{ status: 'completed', conclusion: 'skipped' }], 'check.yml': [ok] }).state, 'red');
});

test('ciVerdict: a run still in progress is pending, not green', () => {
  const v = ciVerdict({ 'ci.yml': [running], 'check.yml': [ok] });
  assert.equal(v.state, 'pending');
  assert.match(v.reason, /ci\.yml/);
});

test('ciVerdict: a commit CI never ran on is pending during the grace period, then red', () => {
  assert.equal(ciVerdict({ 'ci.yml': [], 'check.yml': [ok] }, { graceExpired: false }).state, 'pending');
  const v = ciVerdict({ 'ci.yml': [], 'check.yml': [ok] });
  assert.equal(v.state, 'red');
  assert.match(v.reason, /no push run of ci\.yml/);
});

test('ciVerdict: no workflows at all is red, never vacuously green', () => {
  assert.equal(ciVerdict({}).state, 'red');
});

// ---- UX-02: the site stamps only a version npm actually serves ------------------------------

test('nextSiteStamp: a newer stable published version moves the stamp', () => {
  assert.equal(nextSiteStamp('0.16.0', '0.16.1'), '0.16.1');
  assert.equal(nextSiteStamp('0.9.9', '0.10.0'), '0.10.0', 'numeric, not string, comparison');
});

test('nextSiteStamp: prereleases, re-releases and older versions leave the stamp alone', () => {
  assert.equal(nextSiteStamp('0.16.1', '0.17.0-rc.1'), null);
  assert.equal(nextSiteStamp('0.16.1', '0.16.1'), null);
  assert.equal(nextSiteStamp('0.17.0', '0.16.2'), null);
});

test('the committed stamp is a stable version no newer than package.json', () => {
  const stamp = readPublishedVersion(PLUGIN_ROOT);
  const pkg = JSON.parse(readFileSync(join(PLUGIN_ROOT, 'package.json'), 'utf8')).version;
  assert.match(stamp, /^\d+\.\d+\.\d+$/);
  assert.ok(stamp === pkg || nextSiteStamp(stamp, pkg) === pkg, `stamp ${stamp} must not be ahead of package.json ${pkg}`);
});

test('nextSiteStamp: only the version npm serves as `latest` moves the stamp (T5.5)', () => {
  // A failed site job left the stamp at 0.16.0 after 0.17.0 became npm latest. A later 0.16.5
  // patch publishes as latest-0.16: it is newer than the stamp but is not what npm serves.
  assert.equal(nextSiteStamp('0.16.0', '0.16.5', '0.17.0'), null, 'an older-line patch never becomes the stamp');
  assert.equal(nextSiteStamp('0.16.0', '0.17.0', '0.17.0'), '0.17.0', 'the late 0.17.0 site job still catches up');
  assert.equal(nextSiteStamp('0.16.0', '0.16.1', '0.16.1'), '0.16.1');
});

test('release-steps stamp-site writes the stamp only when it moves forward', () => {
  const root = tmpDir('codeweb-stamp-');
  try {
    const marketplace = (version) => JSON.stringify({ name: 'codeweb', metadata: { version: '0.16.1' }, plugins: [
      { name: 'codeweb', source: { source: 'npm', package: '@ghostlygawd/codeweb', version } }] }, null, 2) + '\n';
    writeTree(root, { 'site/data/published-version.json': '{ "version": "0.16.0" }\n', '.claude-plugin/marketplace.json': marketplace('0.16.0') });
    const pluginPin = () => JSON.parse(readFileSync(join(root, '.claude-plugin', 'marketplace.json'), 'utf8')).plugins[0].source.version;
    const r = runNode(script('release-steps.mjs'), ['stamp-site', '0.16.1', '--root', root, '--npm-latest', '0.16.1']);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(readPublishedVersion(root), '0.16.1');
    assert.equal(pluginPin(), '0.16.1', 'PLG-10: the plugin pin moves with the site stamp, in the same commit');
    assert.equal(readFileSync(join(root, '.claude-plugin', 'marketplace.json'), 'utf8'), marketplace('0.16.1'), 'only the pin changes');
    const again = runNode(script('release-steps.mjs'), ['stamp-site', '0.17.0-rc.1', '--root', root, '--npm-latest', '0.16.1']);
    assert.equal(again.status, 0, again.stderr);
    assert.match(again.stdout, /unchanged/);
    assert.equal(readPublishedVersion(root), '0.16.1', 'a prerelease never becomes the site stamp');
    assert.equal(pluginPin(), '0.16.1', 'a prerelease never becomes the plugin pin');
  } finally { cleanup(root); }
});

test('release-steps stamp-site leaves stamp and pin behind when npm latest is another version (T5.5)', () => {
  const root = tmpDir('codeweb-stamp-latest-');
  try {
    const marketplace = JSON.stringify({ name: 'codeweb', metadata: { version: '0.17.0' }, plugins: [
      { name: 'codeweb', source: { source: 'npm', package: '@ghostlygawd/codeweb', version: '0.16.0' } }] }, null, 2) + '\n';
    writeTree(root, { 'site/data/published-version.json': '{ "version": "0.16.0" }\n', '.claude-plugin/marketplace.json': marketplace });
    // 0.17.0's site job failed every retry; now 0.16.5 publishes on the 0.16 line.
    const r = runNode(script('release-steps.mjs'), ['stamp-site', '0.16.5', '--root', root, '--npm-latest', '0.17.0']);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /unchanged/);
    assert.match(r.stdout, /latest is 0\.17\.0/);
    assert.equal(readPublishedVersion(root), '0.16.0', 'the stamp does not move to an older-line patch');
    assert.equal(readFileSync(join(root, '.claude-plugin', 'marketplace.json'), 'utf8'), marketplace, 'nor does the plugin pin');
  } finally { cleanup(root); }
});

test('release-steps stamp-site fails loudly when npm latest has not caught up to the version (T5.5)', () => {
  // Right after a publish the registry can still report the previous latest. Skipping quietly would
  // leave the stamp and pin behind with a green job; failing lets the site job be re-run.
  const root = tmpDir('codeweb-stamp-lag-');
  try {
    writeTree(root, { 'site/data/published-version.json': '{ "version": "0.16.0" }\n' });
    const r = runNode(script('release-steps.mjs'), ['stamp-site', '0.17.0', '--root', root, '--npm-latest', '0.16.0']);
    assert.equal(r.status, 1, r.stdout);
    assert.match(r.stderr, /npm latest is 0\.16\.0, older than 0\.17\.0/);
    assert.equal(readPublishedVersion(root), '0.16.0');
  } finally { cleanup(root); }
});

// ---- dispatch without a tag: release the version-bump commit --------------------------------

test('release-steps bump-commit walks back to the commit that set package.json to the version', () => {
  const root = tmpDir('codeweb-bump-');
  const id = fixtureGitIdentity();
  const git = (...a) => {
    const r = spawnSync('git', ['-c', `user.name=${id.name}`, '-c', `user.email=${id.email}`, '-c', 'commit.gpgsign=false', ...a],
      { cwd: root, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout.trim();
  };
  const commit = (version, file, msg) => {
    writeTree(root, { 'package.json': JSON.stringify({ name: 'x', version }) + '\n', [file]: msg + '\n' });
    git('add', '-A');
    git('commit', '-q', '--no-verify', '-m', msg);
    return git('rev-parse', 'HEAD');
  };
  try {
    git('init', '-q');
    const first = commit('0.1.0', 'a.txt', 'start');
    const bump = commit('0.2.0', 'b.txt', 'release: v0.2.0');
    commit('0.2.0', 'c.txt', 'feature after the bump');
    const tip = commit('0.2.0', 'd.txt', 'ledger [skip ci]');
    const run = (v) => runNode(script('release-steps.mjs'), ['bump-commit', v, '--root', root]);
    const r = run('0.2.0');
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stdout.trim(), bump, 'the oldest first-parent commit still at 0.2.0');
    assert.equal(run('0.1.0').stdout.trim(), tip, 'HEAD at another version: HEAD (the package.json guard then fails the run)');
    git('checkout', '-q', first);
    assert.equal(run('0.1.0').stdout.trim(), first, 'a root commit at the version is its own bump commit');
  } finally { cleanup(root); }
});
