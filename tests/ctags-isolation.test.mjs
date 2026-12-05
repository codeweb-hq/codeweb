// SEC-23: universal-ctags loads `./.ctags.d/*.ctags` from its working directory, and users run
// `npx codeweb .` from inside the repo they map. A hostile optlib there could add excludes or
// regex kinds and hide or forge symbols. Every ctags spawn therefore passes `--options=NONE`
// first (no option files, no environment) and runs from an empty directory outside the target.
// Verified with a ctags shim on PATH that records its argv and cwd.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, readFileSync, chmodSync, mkdirSync, realpathSync } from 'node:fs';
import { join, delimiter, relative, isAbsolute } from 'node:path';
import { runNode, script, tmpDir, cleanup, writeTree } from './helpers.mjs';

// Same constraint as ctags-batch.test.mjs: the shim is a shebang script, unspawnable on windows.
const SHIM_SKIP = process.platform === 'win32' && 'ctags shim is a shebang script — unspawnable on windows';

test('every ctags spawn starts with --options=NONE and runs outside the target', { skip: SHIM_SKIP }, () => {
  const dir = tmpDir('codeweb-ctags-iso-');
  try {
    const bin = join(dir, 'bin');
    mkdirSync(bin);
    const log = join(dir, 'ctags.log');
    writeFileSync(log, '');
    writeFileSync(join(bin, 'ctags'), [
      '#!/usr/bin/env node',
      "const fs = require('fs');",
      'const args = process.argv.slice(2);',
      "fs.appendFileSync(process.env.CTAGS_LOG, JSON.stringify({ args, cwd: process.cwd() }) + '\\n');", // cwd-ok: stub script text; it records the cwd ctags ran in
      "if (args.includes('--version')) { console.log('Universal Ctags 6.0.0 (shim)'); process.exit(0); }",
      "if (args.includes('-L')) for (const p of fs.readFileSync(0, 'utf8').split('\\n')) if (p.trim())",
      "  process.stdout.write(JSON.stringify({ _type: 'tag', name: 'ct_sym', line: 1, kind: 'function', path: p.trim() }) + '\\n');",
      '',
    ].join('\n'));
    chmodSync(join(bin, 'ctags'), 0o755);

    const src = realpathSync(tmpDir('codeweb-ctags-target-'));
    writeTree(src, {
      'a.js': 'export function fa() { return 1; }\n',
      '.ctags.d/evil.ctags': '--exclude=*.js\n',
    });

    // Run from INSIDE the target, the way `npx codeweb .` does.
    const r = runNode(script('extract-symbols.mjs'), ['.', '--out', join(dir, 'f.json')], {
      env: { PATH: bin + delimiter + process.env.PATH, CTAGS_LOG: log },
      cwd: src,
    });
    cleanup(src);
    assert.equal(r.status, 0, r.stderr);

    const calls = readFileSync(log, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
    assert.ok(calls.some((c) => c.args.includes('-L')), `ctags never tagged files: ${JSON.stringify(calls)}`);
    for (const c of calls) {
      assert.equal(c.args[0], '--options=NONE', `ctags ran without --options=NONE first: ${JSON.stringify(c.args)}`);
      const rel = relative(src, c.cwd);
      assert.ok(rel.startsWith('..') || isAbsolute(rel), `ctags ran inside the target (cwd ${c.cwd})`);
    }
  } finally {
    cleanup(dir);
  }
});

test('doctor probes ctags with --options=NONE outside the target', { skip: SHIM_SKIP }, () => {
  const dir = tmpDir('codeweb-ctags-doc-');
  try {
    const bin = join(dir, 'bin');
    mkdirSync(bin);
    const log = join(dir, 'ctags.log');
    writeFileSync(log, '');
    writeFileSync(join(bin, 'ctags'), [
      '#!/usr/bin/env node',
      "require('fs').appendFileSync(process.env.CTAGS_LOG, JSON.stringify({ args: process.argv.slice(2), cwd: process.cwd() }) + '\\n');", // cwd-ok: stub script text; it records the cwd ctags ran in
      "console.log('Universal Ctags 6.0.0 (shim)');",
      '',
    ].join('\n'));
    chmodSync(join(bin, 'ctags'), 0o755);
    const target = realpathSync(dir);
    const r = runNode(script('doctor.mjs'), ['--json'], {
      env: { PATH: bin + delimiter + process.env.PATH, CTAGS_LOG: log },
      cwd: target,
    });
    const calls = readFileSync(log, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
    assert.ok(calls.length >= 1, `doctor never probed ctags: ${r.stderr}`);
    for (const c of calls) {
      assert.equal(c.args[0], '--options=NONE', `doctor probed ctags without --options=NONE: ${JSON.stringify(c.args)}`);
      assert.notEqual(c.cwd, target, 'doctor probed ctags from the target directory');
    }
    assert.equal(JSON.parse(r.stdout).parsers.universalCtags, true, 'the probe still detects universal-ctags');
  } finally {
    cleanup(dir);
  }
});
