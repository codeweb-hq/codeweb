// Round 2, finding #6: runNodeAsync — the async sibling of runNode. Its whole reason to exist is
// that awaited-in-parallel child processes OVERLAP: node:test runs top-level test()s sequentially,
// and spawnSync bodies serialize even under {concurrency} — only async spawn bodies yield. These
// pin the runNode contract parity (status / stdout / stderr, never rejects) and the overlap itself.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { runNodeAsync, tmpDir, cleanup } from './helpers.mjs';

test('runNodeAsync: runNode contract parity — exit status + captured stderr, no rejection', async () => {
  const dir = tmpDir('codeweb-async-');
  try {
    const s = join(dir, 'exit3.mjs');
    writeFileSync(s, 'console.error("boom to stderr"); process.exit(3);\n');
    const r = await runNodeAsync(s);
    assert.equal(r.status, 3);
    assert.match(r.stderr, /boom to stderr/);
  } finally { cleanup(dir); }
});

// QA-07: this used to time two 400 ms children against a 750 ms wall budget, which failed under
// load (843 ms at --test-concurrency=32). Overlap is now proven by a rendezvous with no clock in
// the assertion: each child announces itself, then waits for its peer's announcement. Concurrent
// children both see their peer and exit 0. Serialized children cannot: the first one runs alone,
// never sees its peer, and gives up with exit 7. The give-up wait only ends a broken run; a
// working runNodeAsync never reaches it, however loaded the machine is.
test('runNodeAsync: two awaited-in-parallel children overlap (each sees the other running)', async () => {
  const dir = tmpDir('codeweb-async-');
  try {
    const s = join(dir, 'rendezvous.mjs');
    writeFileSync(s, [
      "import { writeFileSync, existsSync } from 'node:fs';",
      'const [me, peer] = process.argv.slice(2);',
      "writeFileSync(me, '');",
      'let polls = 0;',
      '(function wait() {',
      '  if (existsSync(peer)) process.exit(0);',
      '  if (++polls > 2000) process.exit(7); // ~20 s alone: the peer never started while this ran',
      '  setTimeout(wait, 10);',
      '})();',
    ].join('\n') + '\n');
    const A = join(dir, 'a.started'), B = join(dir, 'b.started');
    const [a, b] = await Promise.all([runNodeAsync(s, [A, B]), runNodeAsync(s, [B, A])]);
    assert.equal(a.status, 0, `child A never saw child B running (status ${a.status}): runNodeAsync serialized them`);
    assert.equal(b.status, 0, `child B never saw child A running (status ${b.status})`);
  } finally { cleanup(dir); }
});

// T7.1 verifier: a child that reads stdin until it closes (a regressed `codeweb-mcp --help` starts the
// server instead of printing usage) must end, so a broken test fails instead of hanging npm test.
test('runNodeAsync: closes the child\'s stdin, so a child that reads until EOF still exits', async () => {
  const dir = tmpDir('codeweb-async-');
  try {
    const s = join(dir, 'drain.mjs');
    writeFileSync(s, 'process.stdin.resume(); process.stdin.on("end", () => { console.log("eof"); process.exit(0); });\n');
    const r = await runNodeAsync(s);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /eof/);
  } finally { cleanup(dir); }
});
