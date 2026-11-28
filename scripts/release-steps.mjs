#!/usr/bin/env node
/**
 * The decisions .github/workflows/release.yml makes, kept here so they are unit-tested
 * (tests/release-pipeline.test.mjs) instead of living as untested shell.
 *
 *   node scripts/release-steps.mjs dist-tag <version>
 *       Print the npm dist-tag: `next` for a prerelease, `latest` otherwise (OPS-23).
 *   node scripts/release-steps.mjs ci-green --repo <owner/name> --sha <commit>
 *       Wait until the push runs of ci.yml and check.yml for <commit> finish. Exit 0 if all
 *       succeeded, 1 if any did not or none exists (OPS-22). Needs `gh` with actions: read.
 *   node scripts/release-steps.mjs bump-commit <version> [--root <dir>]
 *       Print the commit that set package.json to <version>: walk first parents back from HEAD
 *       while package.json still says <version>. A dispatch with no tag yet releases that commit,
 *       not bot commits on top of it, which CI never runs on. If HEAD is at another version,
 *       print HEAD (the release job's package.json guard then fails the run).
 *   node scripts/release-steps.mjs stamp-site <version> [--root <dir>] [--npm-latest <version>]
 *       Move site/data/published-version.json to <version> if it is a newer stable version
 *       (UX-02), and the plugin's npm pin in .claude-plugin/marketplace.json with it (PLG-10),
 *       and every literal npx recipe pin (README, docs/*.md, the editor lens) with them (T5.6).
 *       Only when npm's dist-tags.latest is <version> (T5.5): stamp-site reads it with
 *       `npm view <pkg> dist-tags.latest` unless --npm-latest supplies it (tests). The release job
 *       runs this only after `npm view` confirms npm serves the version.
 */
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { die, parseArgs } from './lib/cli.mjs';
import { execGit } from './lib/external-tools.mjs';
import {
  npmDistTag, ciVerdict, RELEASE_CI_WORKFLOWS, nextSiteStamp, readPublishedVersion, writePublishedVersion, writePluginPin,
} from './release-utils.mjs';
import { writeNpxPins } from './lib/claim-surfaces.mjs';

const USAGE = [
  'usage: release-steps.mjs dist-tag <version>',
  '       release-steps.mjs ci-green --repo <owner/name> --sha <commit> [--timeout <s>] [--interval <s>] [--grace <s>]',
  '       release-steps.mjs bump-commit <version> [--root <dir>]',
  '       release-steps.mjs stamp-site <version> [--root <dir>] [--npm-latest <version>]',
].join('\n');

const { opts, pos } = parseArgs(process.argv.slice(2), {
  usage: USAGE,
  flags: {
    repo: { type: 'string', default: null },
    sha: { type: 'string', default: null },
    timeout: { type: 'number', default: 2700, min: 0 },
    interval: { type: 'number', default: 30, min: 1 },
    grace: { type: 'number', default: 300, min: 0 },
    root: { type: 'string', default: join(dirname(fileURLToPath(import.meta.url)), '..') },
    'npm-latest': { type: 'string', default: null },
  },
});

const [cmd, arg] = pos;
const semver = (v) => {
  if (!/^\d+\.\d+\.\d+(-[\w.]+)?$/.test(v || '')) die(`expected a semver version X.Y.Z (got "${v ?? ''}")\n${USAGE}`, 2);
  return v;
};

if (cmd === 'dist-tag') {
  console.log(npmDistTag(semver(arg)));
} else if (cmd === 'stamp-site') {
  const version = semver(arg);
  const current = readPublishedVersion(opts.root);
  let latest = opts['npm-latest'];
  if (latest == null) {
    const pkg = JSON.parse(readFileSync(join(opts.root, 'package.json'), 'utf8')).name;
    try {
      latest = execFileSync(process.platform === 'win32' ? 'npm.cmd' : 'npm', ['view', pkg, 'dist-tags.latest'],
        { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], shell: process.platform === 'win32' }).trim();
    } catch (e) { die(`could not read npm dist-tags.latest for ${pkg}; leaving the stamp alone\n${e.stderr || e.message}`, 1); }
  }
  // A latest OLDER than the version just verified on npm means the registry has not caught up yet:
  // fail so the site job can be re-run, instead of passing green with the stamp left behind.
  if (nextSiteStamp(latest, version) === version) {
    die(`npm latest is ${latest}, older than ${version}: the registry has not caught up; re-run the site job`, 1);
  }
  const next = nextSiteStamp(current, version, latest);
  if (next) {
    // Recipe pins first: writeNpxPins refuses a .github/ pin before writing anything, so a refusal
    // leaves the stamp and the plugin pin unmoved too.
    let recipes;
    try { recipes = writeNpxPins(opts.root, next); } catch (e) { die(e.message, 1); }
    writePublishedVersion(opts.root, next);
    writePluginPin(opts.root, next);
    console.log(`site stamp, plugin pin and npx recipe pins: ${current} -> ${next}${recipes.length ? ` (${recipes.join(', ')})` : ''}`);
  } else if (latest !== version) {
    console.log(`site stamp unchanged at ${current} (npm latest is ${latest}, not ${version})`);
  } else {
    console.log(`site stamp unchanged at ${current} (published ${version} is a prerelease or not newer)`);
  }
} else if (cmd === 'bump-commit') {
  const version = semver(arg);
  const git = (...a) => execGit(a, { cwd: opts.root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  const versionAt = (rev) => {
    try { return JSON.parse(git('show', `${rev}:package.json`)).version; } catch { return null; }
  };
  let sha = git('rev-parse', 'HEAD');
  if (versionAt(sha) === version) {
    for (;;) {
      let parent;
      try { parent = git('rev-parse', '--verify', '-q', `${sha}^1`); } catch { break; } // root commit
      if (versionAt(parent) !== version) break;
      sha = parent;
    }
  }
  console.log(sha);
} else if (cmd === 'ci-green') {
  if (!opts.repo || !opts.sha) die(`ci-green needs --repo and --sha\n${USAGE}`, 2);
  const runsFor = (wf) => JSON.parse(execFileSync('gh', [
    'run', 'list', '--repo', opts.repo, '--commit', opts.sha, '--workflow', wf,
    '--event', 'push', '--limit', '50', '--json', 'status,conclusion',
  ], { encoding: 'utf8' }) || '[]');
  const started = Date.now();
  for (;;) {
    const elapsed = (Date.now() - started) / 1000;
    const runs = Object.fromEntries(RELEASE_CI_WORKFLOWS.map((wf) => [wf, runsFor(wf)]));
    const v = ciVerdict(runs, { graceExpired: elapsed >= opts.grace });
    if (v.state === 'green') { console.log(`CI is green for ${opts.sha}: ${v.reason}`); break; }
    if (v.state === 'red') {
      console.log(`::error::CI is not green for ${opts.sha}: ${v.reason}. A release ships only a commit whose full CI passed. Re-run the failed workflow, or release a commit CI has run on.`);
      process.exit(1);
    }
    if (elapsed >= opts.timeout) {
      console.log(`::error::CI did not finish for ${opts.sha} within ${opts.timeout}s: ${v.reason}`);
      process.exit(1);
    }
    console.log(`waiting for CI on ${opts.sha}: ${v.reason}`);
    await new Promise((r) => setTimeout(r, opts.interval * 1000));
  }
} else {
  die(cmd ? `unknown command: ${cmd}\n${USAGE}` : USAGE, 2);
}
