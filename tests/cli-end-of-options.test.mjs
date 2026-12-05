// MCP-01 / SEC-04: lib/cli.mjs parseArgs honours the POSIX end-of-options marker. Every token
// after the first bare `--` is a positional, even when it starts with `-` — so a caller-chosen
// value placed after `--` (the MCP server's graph path, symbol, query) can never become a flag.
// A `--` consumed as a flag's VALUE is just that value, not a terminator.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseArgs } from '../scripts/lib/cli.mjs';
import { runNode, script } from './helpers.mjs';

const SPEC = { usage: 'usage: t.mjs [flags] <pos>', flags: { write: { type: 'bool' }, into: { type: 'string' }, json: { type: 'bool', default: false } } };

test('parseArgs: tokens after `--` are positionals, never flags', () => {
  const { opts, pos } = parseArgs(['--json', '--', '--write', '--into=x', '-h'], SPEC);
  assert.deepEqual(pos, ['--write', '--into=x', '-h']);
  assert.equal(opts.write, undefined, '--write after -- must not set the write flag');
  assert.equal(opts.into, undefined);
  assert.equal(opts.json, true, 'flags before -- still parse');
});

test('parseArgs: `--help` after `--` is a literal positional (no usage, no exit)', () => {
  const { pos } = parseArgs(['--', '--help'], SPEC);
  assert.deepEqual(pos, ['--help']);
});

test('parseArgs: only the first bare `--` terminates; later ones are positionals', () => {
  const { pos } = parseArgs(['a', '--', '--', 'b'], SPEC);
  assert.deepEqual(pos, ['a', '--', 'b']);
});

test('parseArgs: a `--` consumed as a flag value stays that value and does not terminate', () => {
  const { opts, pos } = parseArgs(['--into', '--', '--write', '--', '--json'], SPEC);
  assert.equal(opts.into, '--');
  assert.equal(opts.write, true);
  assert.deepEqual(pos, ['--json']);
  assert.equal(opts.json, false);
});

test('parseArgs: a real CLI treats a post-`--` positional literally (explain.mjs symbol "--help")', () => {
  const r = runNode(script('explain.mjs'), ['--json', '--', '/nonexistent-codeweb-graph.json', '--help']);
  assert.doesNotMatch(r.stdout, /^usage:/m, 'usage must not print for a literal positional');
  assert.equal(r.status, 2);
  assert.match(r.stderr, /graph not found: \/nonexistent-codeweb-graph\.json/, 'the graph positional is used as given');
});
