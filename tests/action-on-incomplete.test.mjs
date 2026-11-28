// AC-41 / OPS-01: the composite Action exposes the on-incomplete control and hands it to ci-gate
// through CODEWEB_ON_INCOMPLETE (inputs pass through env, never inline into the shell).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { PLUGIN_ROOT } from './helpers.mjs';

const yml = readFileSync(join(PLUGIN_ROOT, '.github', 'actions', 'codeweb-gate', 'action.yml'), 'utf8');

test('ac_41: the Action input on-incomplete defaults to warn and reaches ci-gate as CODEWEB_ON_INCOMPLETE', () => {
  assert.match(yml, /\n  on-incomplete:\n[\s\S]*?default: 'warn'\n/, 'input exists with a warn default');
  assert.match(yml, /CODEWEB_ON_INCOMPLETE_INPUT: \$\{\{ inputs\.on-incomplete \}\}/, 'passed through env, not inline');
  assert.match(yml, /export CODEWEB_ON_INCOMPLETE="\$CODEWEB_ON_INCOMPLETE_INPUT"/, 'ci-gate reads the env var');
  assert.match(yml, /"\$CODEWEB_REPORT_ONLY" = "true" \] && \[ "\$CODEWEB_ON_INCOMPLETE" = "fail" \]; then export CODEWEB_ON_INCOMPLETE=warn/,
    'report-only never blocks on pre-existing limits');
  assert.doesNotMatch(yml, /\$\{\{ inputs\.on-incomplete \}\}"?\s*\\?\n\s*--/, 'never interpolated into the ci-gate command line');
});
