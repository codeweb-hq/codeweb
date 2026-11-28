// Teams claims (CHARTER.md R5, 2026-11-28: "Teams is described as planned").
//
// The regression class is a PRESENT-TENSE CLAIM about a service a stranger cannot install: "codeweb
// Teams keeps this trajectory for every repo" printed in third-party PR comments, linking to an org
// dashboard that does not exist (CLI-05, OPS-19, UX-08, PRD-03). The charter's price intent
// "becomes a public claim only when the service is real", and the same holds for what Teams does.
//
// TEAMS_PUBLIC in scripts/lib/product-copy.mjs is the one switch. While it is false, every
// claim-bearing surface is swept sentence by sentence: a sentence that names Teams and uses a
// present-tense capability verb must also carry a hedge ("planned", "will", "intended", ...).
// Flipping the switch is the moment the service is real, and that is a charter decision.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { PLUGIN_ROOT } from './helpers.mjs';
import * as copy from '../scripts/lib/product-copy.mjs';

const read = (p) => readFileSync(join(PLUGIN_ROOT, p), 'utf8');
const tracked = () => execFileSync('git', ['ls-files'], { cwd: PLUGIN_ROOT, encoding: 'utf8' }).split('\n').filter(Boolean);

/** Present-tense verbs that describe a running service doing something for you. */
const CAPABILITY = /\b(keeps|does|tracks|hosts|runs|gives|provides|stores|holds|aggregates|lets|offers|accepts|includes|delivers|shows|sends|posts|syncs|watches|now exists|is (?:live|available|open))\b/i;
/** Words that make the same sentence a statement of intent rather than a claim. */
const HEDGE = /\b(planned|plans?|intended|intends|intent|will|would|in development|not yet|not a live offer|still being built)\b/i;

/** Readable text of a surface: markup, comments, and URLs removed, split into sentences. */
function sentences(text) {
  return text
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\]\([^)]*\)/g, ']')
    .replace(/https?:\/\/\S+/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .split(/(?<=[.!?])\s+|\n\s*\n/)
    .map((s) => s.replace(/\s+/g, ' ').trim())
    .filter(Boolean);
}

/** Sentences that name Teams with a capability verb and no hedge. */
function unhedgedTeamsClaims(text) {
  return sentences(text).filter((s) => /\bTeams\b/.test(s) && CAPABILITY.test(s) && !HEDGE.test(s));
}

/** Every claim-bearing surface a stranger reads: CLI copy, site sources, README, docs, manifests. */
function claimSurfaces() {
  const files = tracked().filter((f) =>
    /^site\/(content|templates)\/.+\.html$/.test(f) ||
    /^site\/data\/.+\.json$/.test(f) ||
    /^docs\/[^/]+\.md$/.test(f) ||
    /^\.claude-plugin\/.+\.json$/.test(f) ||
    /^\.github\/actions\/.+\/action\.yml$/.test(f) ||
    ['README.md', 'package.json', 'server.json'].includes(f));
  return files.map((f) => [f, read(f)]);
}

test('the Teams switch exists, and it is off while the pricing page says "not a live offer"', () => {
  assert.equal(typeof copy.TEAMS_PUBLIC, 'boolean', 'scripts/lib/product-copy.mjs exports TEAMS_PUBLIC');
  const pricing = read('site/content/pricing.html');
  if (/not a live offer/i.test(pricing)) {
    assert.equal(copy.TEAMS_PUBLIC, false, 'the pricing page says Teams is not live, so the switch must say so too');
  }
});

test('the CLI upgrade lines describe Teams as planned', { skip: copy.TEAMS_PUBLIC ? 'Teams is public' : false }, () => {
  for (const name of ['TEAMS_DASHBOARD_LINE', 'TEAMS_TREND_NUDGE']) {
    const line = copy[name];
    assert.match(line, /\bplanned\b/i, `${name} says "planned"`);
    assert.deepEqual(unhedgedTeamsClaims(line), [], `${name} makes no present-tense Teams claim`);
    assert.doesNotMatch(line, /org dashboard/i, `${name} links no dashboard that does not exist`);
  }
});

test('no claim-bearing surface uses a present-tense capability verb for Teams', { skip: copy.TEAMS_PUBLIC ? 'Teams is public' : false }, () => {
  const surfaces = claimSurfaces();
  assert.ok(surfaces.length > 10, `sanity: the sweep reads the surfaces (got ${surfaces.length})`);
  const hits = surfaces.flatMap(([f, text]) => unhedgedTeamsClaims(text).map((s) => `${f}: "${s}"`));
  assert.deepEqual(hits, [], `R5: describe Teams as planned until a stranger can install it:\n${hits.join('\n')}`);
});

test('the sweep catches the wording it exists to catch', () => {
  // A sweep that matched nothing would pass forever.
  assert.equal(unhedgedTeamsClaims('codeweb Teams keeps this trajectory for every repo in the org.').length, 1);
  assert.equal(unhedgedTeamsClaims('Tracking this across every repo is what codeweb Teams does.').length, 1);
  assert.equal(unhedgedTeamsClaims('codeweb Teams (planned) will keep this trajectory for every repo.').length, 0);
  assert.equal(unhedgedTeamsClaims('Microsoft Teams is a chat app.').length, 0, 'no capability verb, no hit');
});

test('no production surface links a development GitHub App', () => {
  // UX-08 / PRD-03: both pricing CTAs installed `codeweb-teams-dev`, a private app a stranger
  // cannot complete. The scripts sweep covers CLI output; site/ and docs/ cover every page.
  const hits = tracked()
    .filter((f) => /^(site|docs|scripts)\//.test(f) || f === 'README.md')
    .filter((f) => /\.(html|md|mjs|json|xml|txt)$/.test(f))
    .filter((f) => /\/apps\/[\w-]+-dev\b|teams-dev/.test(read(f)));
  assert.deepEqual(hits, [], `a -dev app is not a production destination: ${hits.join(', ')}`);
});
