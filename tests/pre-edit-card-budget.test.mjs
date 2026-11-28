// PLG-22 (T8.5): the pre-edit hook's card is described as the size it is.
//
// hooks/README.md and the hook's header said "one line of blast-radius awareness". The card the
// hook injects is a headline, a scope line, the explain summary, top callers, tests and a footer:
// up to six lines, 719-875 bytes on codeweb's own repo. The docs now state the budget, and this
// test holds the card to the numbers the README states, read from the README itself.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { PLUGIN_ROOT, runNode, tmpDir, cleanup, writeTree, script } from './helpers.mjs';
import { preview } from '../hooks/pre-edit-impact.mjs';

const README = readFileSync(join(PLUGIN_ROOT, 'hooks/README.md'), 'utf8');
const HOOK = readFileSync(join(PLUGIN_ROOT, 'hooks/pre-edit-impact.mjs'), 'utf8');

// A hub with many callers across files and a test file, so every optional card line appears.
const callers = Object.fromEntries(Array.from({ length: 8 }, (_, i) => [
  `src/features/feature-module-${i}.js`,
  `import { normalizeRequestConfiguration } from '../core/request-configuration.js';\nexport function handleFeatureRequest${i}(x) {\n  return normalizeRequestConfiguration(x);\n}\n`,
]));
const FIXTURE = {
  'src/core/request-configuration.js': 'export function normalizeRequestConfiguration(x) {\n  return mergeDefaults(x);\n}\nexport function mergeDefaults(x) {\n  return { ...x };\n}\n',
  ...callers,
  'test/request-configuration.test.js': "import { normalizeRequestConfiguration } from '../src/core/request-configuration.js';\nexport function testNormalize() {\n  return normalizeRequestConfiguration({});\n}\n",
};

test('PLG-22: hooks/README.md states the card budget instead of "one line"', () => {
  assert.doesNotMatch(README, /one line of blast-radius/i, 'the README no longer says one line');
  assert.doesNotMatch(HOOK.split('\n').slice(0, 12).join('\n'), /one line/i, 'nor does the hook header');
  assert.match(README, /at most \d+ lines/i, 'the README states a line budget');
  assert.match(README, /under \d+ KB/i, 'and a size budget');
});

test('PLG-22: the injected card fits the line and byte budget the README states', async () => {
  const maxLines = Number(/at most (\d+) lines/i.exec(README)[1]);
  const maxBytes = Number(/under (\d+) KB/i.exec(README)[1]) * 1024;
  const dir = tmpDir('codeweb-card-');
  try {
    writeTree(dir, FIXTURE);
    const r = runNode(script('run.mjs'), [dir, '--out-dir', join(dir, '.codeweb')]);
    assert.equal(r.status, 0, r.stderr);
    const fp = join(dir, 'src/core/request-configuration.js');
    for (const tool_input of [
      { file_path: fp },
      { file_path: fp, old_string: 'return mergeDefaults(x);', new_string: 'return mergeDefaults(x) || {};' },
    ]) {
      const card = await preview(JSON.stringify({ tool_input }));
      assert.ok(card, 'the hub file gets a card');
      const lines = card.split('\n').length;
      const bytes = Buffer.byteLength(card);
      assert.ok(lines <= maxLines, `card is ${lines} lines; the README promises at most ${maxLines}:\n${card}`);
      assert.ok(bytes < maxBytes, `card is ${bytes} bytes; the README promises under ${maxBytes}:\n${card}`);
    }
  } finally { cleanup(dir); }
});
