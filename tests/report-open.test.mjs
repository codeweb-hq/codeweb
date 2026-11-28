// SEC-05 / CLI-03: `--open` must hand the report path to the opener as ONE argv entry, never
// through a shell. The old code ran `open "<path>"` with `shell: true`, and `$(...)` expands
// inside double quotes, so a target directory named `inj$(touch ...)dir` ran a command.
// A stub `open` / `xdg-open` on PATH records its argv, so no real app ever launches.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, readFileSync, chmodSync, mkdirSync, existsSync } from 'node:fs';
import { join, delimiter } from 'node:path';
import { runNode, script, tmpDir, cleanup, writeTree } from './helpers.mjs';

// The stub is a shebang node script: windows cannot spawn it without a shell (the opener there
// is explorer.exe, a real binary). The behavior under test is the unix argv path.
const STUB_SKIP = process.platform === 'win32' && 'opener stub is a shebang script — unspawnable on windows';

test('--open passes a hostile target path as one argument and runs nothing from it', { skip: STUB_SKIP }, () => {
  const dir = tmpDir('codeweb-open-');
  try {
    const bin = join(dir, 'bin');
    mkdirSync(bin);
    const log = join(dir, 'opener.log');
    const stub = [
      '#!/usr/bin/env node',
      "require('fs').appendFileSync(process.env.OPENER_LOG, JSON.stringify(process.argv.slice(2)) + '\\n');",
      '',
    ].join('\n');
    for (const name of ['open', 'xdg-open']) {
      writeFileSync(join(bin, name), stub);
      chmodSync(join(bin, name), 0o755);
    }
    // No slash may appear in a directory name, so the payload names its target through an env
    // var. A shell expands `$(touch $CW_PWNED)`; an argv array leaves it as literal bytes.
    const pwned = join(dir, 'PWNED');
    const src = join(dir, 'inj$(touch $CW_PWNED)dir');
    writeTree(src, { 'a.js': 'export function a() { return 1; }\n' });

    const r = runNode(script('run.mjs'), [src, '--open'], {
      env: { PATH: bin + delimiter + process.env.PATH, OPENER_LOG: log, CW_PWNED: pwned },
      cwd: dir,
    });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(existsSync(pwned), false, 'the directory name was executed by a shell');

    assert.ok(existsSync(log), 'the opener was never called');
    const calls = readFileSync(log, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
    assert.equal(calls.length, 1, `expected one opener call, got ${JSON.stringify(calls)}`);
    assert.deepEqual(calls[0], [join(src, '.codeweb', 'report.html')], 'the opener gets exactly the report path');
  } finally {
    cleanup(dir);
  }
});
