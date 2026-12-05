// SEC-05 / CLI-03: `--open` must hand the report path to the opener as ONE argv entry, never
// through a shell. The old code ran `open "<path>"` with `shell: true`, and `$(...)` expands
// inside double quotes, so a target directory named `inj$(touch ...)dir` ran a command.
// A stub `open` / `xdg-open` on PATH records its argv, so no real app ever launches.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, readFileSync, chmodSync, mkdirSync, existsSync } from 'node:fs';
import { join, delimiter } from 'node:path';
import { spawnSync } from 'node:child_process';
import { runNode, script, tmpDir, cleanup, writeTree } from './helpers.mjs';
import { openerCommand } from '../scripts/lib/open-file.mjs';

// The stub is a shebang node script: windows cannot spawn it without a shell (the opener there
// is PowerShell, pinned by the openerCommand tests below). The behavior under test is the unix argv path.
const STUB_SKIP = process.platform === 'win32' && 'opener stub is a shebang script — unspawnable on windows';

function stubOpeners(dir) {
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
  const calls = () => (existsSync(log) ? readFileSync(log, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
  return { env: { PATH: bin + delimiter + process.env.PATH, OPENER_LOG: log }, calls };
}

test('--open passes a hostile target path as one argument and runs nothing from it', { skip: STUB_SKIP }, () => {
  const dir = tmpDir('codeweb-open-');
  try {
    const { env, calls: openerCalls } = stubOpeners(dir);
    // No slash may appear in a directory name, so the payload names its target through an env
    // var. A shell expands `$(touch $CW_PWNED)`; an argv array leaves it as literal bytes.
    const pwned = join(dir, 'PWNED');
    const src = join(dir, 'inj$(touch $CW_PWNED)dir');
    writeTree(src, { 'a.js': 'export function a() { return 1; }\n' });

    const r = runNode(script('run.mjs'), [src, '--open'], {
      env: { ...env, CW_PWNED: pwned },
      cwd: dir,
    });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(existsSync(pwned), false, 'the directory name was executed by a shell');

    const calls = openerCalls();
    assert.equal(calls.length, 1, `expected one opener call, got ${JSON.stringify(calls)}`);
    assert.deepEqual(calls[0], [join(src, '.codeweb', 'report.html')], 'the opener gets exactly the report path');
  } finally {
    cleanup(dir);
  }
});

// A rerun with an unchanged fragment reuses every stage and never runs build-report, which is
// where --open used to live. It still printed "the map is opening in your browser".
test('--open on a rerun that reuses stages still opens the report', { skip: STUB_SKIP }, () => {
  const dir = tmpDir('codeweb-open-rerun-');
  try {
    const { env, calls } = stubOpeners(dir);
    const src = join(dir, 'proj');
    writeTree(src, { 'a.js': 'export function a() { return 1; }\n' });
    const first = runNode(script('run.mjs'), [src, '--open'], { env, cwd: dir });
    assert.equal(first.status, 0, first.stderr);
    const second = runNode(script('run.mjs'), [src, '--open'], { env, cwd: dir });
    assert.equal(second.status, 0, second.stderr);
    assert.match(second.stderr, /stages reused/, 'the second run took the reuse path');
    const report = join(src, '.codeweb', 'report.html');
    assert.deepEqual(calls(), [[report], [report]], 'each --open run calls the opener once');
  } finally {
    cleanup(dir);
  }
});

// The Windows opener cannot run here, so pin its construction. explorer.exe split unquoted commas
// (`pkg,payload.exe,`) and cmd re-parses `&`; PowerShell reads the path from an env var, so the
// path never appears in the command line at all.
test('openerCommand: windows passes the path only through CODEWEB_OPEN', () => {
  const hostile = 'C:\\Users\\me\\pkg,payload.exe,&calc $(x) \'q\' "d"\\.codeweb\\report.html';
  const o = openerCommand('win32', hostile, { PATH: 'p' });
  assert.equal(o.cmd, 'powershell.exe');
  assert.deepEqual(o.args, ['-NoProfile', '-NonInteractive', '-Command', 'Invoke-Item -LiteralPath $env:CODEWEB_OPEN']);
  assert.equal(o.env.CODEWEB_OPEN, hostile);
  assert.equal(o.env.PATH, 'p', 'the rest of the environment is kept');
  assert.ok(!o.args.some((a) => a.includes('payload')), 'the path is never in argv');
});

test('openerCommand: macOS and Linux pass the path as one argv entry', () => {
  const p = '/tmp/inj$(touch x)dir/.codeweb/report.html';
  assert.deepEqual(openerCommand('darwin', p, {}), { cmd: 'open', args: [p], env: {} });
  assert.deepEqual(openerCommand('linux', p, {}), { cmd: 'xdg-open', args: [p], env: {} });
});

// The pinned string above must also be a command PowerShell accepts: `Start-Process -LiteralPath`
// looked right and threw (no such parameter), and the best-effort catch hid it. Run the same
// command line with Get-Item in place of Invoke-Item (same -LiteralPath parameter, opens nothing)
// on a real file whose name carries every character that broke an earlier opener. Windows runs
// powershell.exe; elsewhere PowerShell 7 (`pwsh`, preinstalled on GitHub's ubuntu runners) parses
// the same arguments, so the check runs on every CI leg.
const PWSH = process.platform === 'win32' ? 'powershell.exe'
  : (spawnSync('pwsh', ['-NoProfile', '-Command', 'exit 0']).status === 0 ? 'pwsh' : null);
test('openerCommand: the windows command line runs in PowerShell with a hostile file name', {
  skip: !PWSH && 'no PowerShell on this machine',
}, () => {
  const dir = tmpDir('codeweb-open-ps-');
  try {
    const file = join(dir, "pkg,payload.exe,&calc $(x) 'q'.html");
    writeFileSync(file, '<!doctype html>\n');
    const o = openerCommand('win32', file, process.env);
    assert.equal(o.cmd, 'powershell.exe');
    const args = o.args.map((a) => a.replace('Invoke-Item', 'Get-Item'));
    assert.notDeepEqual(args, o.args, 'the probe swapped the verb');
    const r = spawnSync(PWSH, args, { env: o.env, encoding: 'utf8' });
    assert.equal(r.status, 0, `PowerShell rejected the command: ${r.stderr}`);
    assert.match(r.stdout, /pkg,payload\.exe,&calc/, 'Get-Item resolved the exact file');
  } finally {
    cleanup(dir);
  }
});
