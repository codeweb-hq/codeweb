// SEC-06 (P1): writes left the repo through symlinks. Git preserves committed symlinks, and codeweb
// wrote into <target>/.codeweb without lstat: atomicWrite used statSync and history.mjs used
// appendFileSync, both of which follow links. Reproduced:
//   PoC 1  .codeweb -> <outside>             a map wrote 17 files into <outside>
//   PoC 2  .codeweb/history.jsonl -> victim  a map appended a JSON line to the victim file
// Hooks and the MCP server wrote stats.json, flagged.json and caches into the same directory.
// Now: ensureWorkspace refuses a symlinked or non-directory .codeweb (and a workspace holding a
// symlink) unless --out-dir was given; every workspace write goes through safeWrite, which refuses
// symlink leaves and appends with O_NOFOLLOW.
//
// SEC-10 (symlink half): serve.mjs read through in-root symlinks to any file on disk.
// T1.3 verifier note (c): confinePath allowed an in-root symlink leaf that dangles outside.
//
// Every assertion about outside files is byte-for-byte: the directory listing and each file's
// bytes are identical before and after.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { join, dirname } from 'node:path';
import {
  existsSync, readFileSync, writeFileSync, mkdirSync, symlinkSync, readdirSync, realpathSync,
  renameSync, lstatSync, linkSync, mkdtempSync, rmSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { tmpDir, cleanup, script, writeTree, runNode, PLUGIN_ROOT, fixtureGitIdentity } from './helpers.mjs';

const VICTIM = 'ORIGINAL VICTIM CONTENT\n';
const SRC = {
  'core/util.js': 'export function fmtId(x) {\n  return String(x).trim();\n}\nexport function fmtAll(xs) {\n  return xs.map(fmtId);\n}\n',
  'app.js': "import { fmtId, fmtAll } from './core/util.js';\nexport function main() {\n  return fmtAll([fmtId(1), fmtId(2)]);\n}\n",
  'app2.js': "import { fmtId } from './core/util.js';\nexport function render(x) {\n  return fmtId(x) + '!';\n}\n",
};

// Windows: creating symlinks needs Developer Mode or admin (GitHub's Windows runners allow it).
// Probe once; where it fails, the symlink tests are DECLARED skips, so the CI skip ceiling sees them.
// Windows has no O_NOFOLLOW, so there the lstat check is the only guard on appends: these tests are
// the evidence that it holds.
const CAN_SYMLINK = (() => {
  const probe = mkdtempSync(join(tmpdir(), 'codeweb-symlink-probe-'));
  try {
    writeFileSync(join(probe, 'f'), '');
    symlinkSync(join(probe, 'f'), join(probe, 'file-link'));
    symlinkSync(probe, join(probe, 'dir-link'), 'dir');
    return true;
  } catch { return false; } finally { rmSync(probe, { recursive: true, force: true }); }
})();
const LINKS = { skip: !CAN_SYMLINK && 'creating symlinks needs Developer Mode or admin' };

let BASE;
before(() => { BASE = realpathSync.native(tmpDir('codeweb-wslink-')); });
after(() => { cleanup(BASE); });

// name -> bytes (hex) for every entry under dir, recursively; symlinks recorded by their target.
function snapshot(dir) {
  const out = {};
  const walk = (d, prefix) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, e.name);
      const key = prefix + e.name;
      if (e.isSymbolicLink()) out[key] = 'link';
      else if (e.isDirectory()) walk(p, key + '/');
      else out[key] = readFileSync(p).toString('hex');
    }
  };
  walk(dir, '');
  return out;
}

const runHook = (hook, payload) => spawnSync(process.execPath, [join(PLUGIN_ROOT, 'hooks', hook)], { input: JSON.stringify(payload), encoding: 'utf8' });

// ---- the two SEC-06 PoCs --------------------------------------------------------------------

test('SEC-06 PoC 1: a .codeweb symlink is refused with a clear error and nothing lands outside', LINKS, () => {
  const repo = join(BASE, 'poc1', 'repo');
  const outside = join(BASE, 'poc1', 'outside');
  writeTree(repo, SRC);
  writeTree(outside, { 'keep.txt': VICTIM });
  symlinkSync(outside, join(repo, '.codeweb'), 'dir');
  const before = snapshot(outside);

  const r = runNode(script('run.mjs'), [repo]);

  assert.notEqual(r.status, 0, 'the map must not succeed through a symlinked workspace');
  assert.match(r.stderr, /\.codeweb.*symbolic link/i, `a clear error names the symlink (stderr: ${r.stderr})`);
  assert.deepEqual(snapshot(outside), before, 'the outside directory is byte-identical');
});

test('SEC-06 PoC 1 (dangling): a .codeweb symlink to a missing directory creates nothing', LINKS, () => {
  const repo = join(BASE, 'poc1d', 'repo');
  const outsideParent = join(BASE, 'poc1d');
  writeTree(repo, SRC);
  symlinkSync(join(outsideParent, 'made-by-codeweb'), join(repo, '.codeweb'), 'dir');

  const r = runNode(script('run.mjs'), [repo]);

  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /symbolic link/i);
  assert.equal(existsSync(join(outsideParent, 'made-by-codeweb')), false, 'the link target was not created');
});

test('SEC-06 PoC 2: a history.jsonl symlink is refused with a clear error and the victim is untouched', LINKS, () => {
  const root = join(BASE, 'poc2');
  const repo = join(root, 'repo');
  writeTree(repo, SRC);
  writeFileSync(join(root, 'victim.txt'), VICTIM);
  mkdirSync(join(repo, '.codeweb'));
  symlinkSync(join('..', '..', 'victim.txt'), join(repo, '.codeweb', 'history.jsonl'));

  const r = runNode(script('run.mjs'), [repo]);

  assert.notEqual(r.status, 0, 'a workspace holding a planted symlink is refused');
  assert.match(r.stderr, /history\.jsonl.*symbolic link/i, `a clear error names the leaf (stderr: ${r.stderr})`);
  assert.equal(readFileSync(join(root, 'victim.txt'), 'utf8'), VICTIM, 'the victim is byte-identical');
});

test('SEC-06: --out-dir given explicitly may be a symlink to a real directory (the user chose it)', LINKS, () => {
  const repo = join(BASE, 'explicit', 'repo');
  const real = join(BASE, 'explicit', 'maps');
  writeTree(repo, SRC);
  mkdirSync(real);
  symlinkSync(real, join(BASE, 'explicit', 'maps-link'), 'dir');

  const r = runNode(script('run.mjs'), [repo, '--out-dir', join(BASE, 'explicit', 'maps-link')]);

  assert.equal(r.status, 0, r.stderr);
  assert.ok(existsSync(join(real, 'graph.json')), 'the map lands in the directory the link names');
});

test('SEC-06: an explicit --out-dir that is a file is refused', () => {
  const repo = join(BASE, 'explicit-file', 'repo');
  writeTree(repo, SRC);
  writeFileSync(join(BASE, 'explicit-file', 'not-a-dir'), VICTIM);

  const r = runNode(script('run.mjs'), [repo, '--out-dir', join(BASE, 'explicit-file', 'not-a-dir')]);

  assert.equal(r.status, 2, r.stderr);
  assert.match(r.stderr, /not a directory/i);
  assert.equal(readFileSync(join(BASE, 'explicit-file', 'not-a-dir'), 'utf8'), VICTIM);
});

// ---- hooks ----------------------------------------------------------------------------------

test('SEC-06: hooks given a symlinked .codeweb write nothing and exit 0', LINKS, () => {
  const root = join(BASE, 'hooks');
  const repo = join(root, 'repo');
  writeTree(repo, SRC);
  const m = runNode(script('run.mjs'), [repo]);
  assert.equal(m.status, 0, m.stderr);
  // Move the real workspace outside and plant a link to it: every map file the hooks read is
  // valid, so any write they attempt would land outside.
  const outside = join(root, 'outside-ws');
  renameSync(join(repo, '.codeweb'), outside);
  symlinkSync(outside, join(repo, '.codeweb'), 'dir');
  const before = snapshot(outside);

  const brief = runHook('session-brief.mjs', { cwd: repo });
  const pre = runHook('pre-edit-impact.mjs', { tool_name: 'Edit', tool_input: { file_path: join(repo, 'core', 'util.js') } });
  // An edit that drops fmtId's callers' target: a structural regression the post-edit hook flags.
  writeFileSync(join(repo, 'core', 'util.js'), 'export function fmtAll(xs) {\n  return xs;\n}\n');
  const post = runHook('post-edit-diff.mjs', { tool_name: 'Edit', tool_input: { file_path: join(repo, 'core', 'util.js') } });

  for (const [name, r] of [['session-brief', brief], ['pre-edit-impact', pre], ['post-edit-diff', post]]) {
    assert.equal(r.status, 0, `${name} stays fail-open (exit 0): ${r.stderr}`);
  }
  assert.deepEqual(snapshot(outside), before, 'no hook wrote into the linked workspace');
});

// ---- library: ensureWorkspace / safeWrite / atomicWrite / confinePath ----------------------

test('ensureWorkspace: default workspace refuses a symlink and a file; creates a missing one', LINKS, async () => {
  const { ensureWorkspace } = await import('../scripts/lib/trust.mjs');
  const dir = join(BASE, 'ensure');
  const outside = join(dir, 'outside');
  mkdirSync(outside, { recursive: true });

  const fresh = join(dir, 'a');
  mkdirSync(fresh);
  assert.deepEqual(ensureWorkspace(join(fresh, '.codeweb')), { ws: join(fresh, '.codeweb'), problem: null });
  assert.ok(lstatSync(join(fresh, '.codeweb')).isDirectory());

  const linked = join(dir, 'b');
  mkdirSync(linked);
  symlinkSync(outside, join(linked, '.codeweb'), 'dir');
  const r1 = ensureWorkspace(join(linked, '.codeweb'));
  assert.equal(r1.ws, null);
  assert.match(r1.problem, /symbolic link/);

  const file = join(dir, 'c');
  mkdirSync(file);
  writeFileSync(join(file, '.codeweb'), 'x');
  const r2 = ensureWorkspace(join(file, '.codeweb'));
  assert.equal(r2.ws, null);
  assert.match(r2.problem, /not a directory/);

  // explicit: a symlink to a directory is the user's choice; the real path is what gets used
  const r3 = ensureWorkspace(join(linked, '.codeweb'), { explicitOutDir: true });
  assert.deepEqual(r3, { ws: outside, problem: null });
  assert.deepEqual(readdirSync(outside), [], 'ensureWorkspace itself writes nothing');
});

test('safeWrite: refuses a symlink leaf (write and append) and leaves its target byte-identical', LINKS, async () => {
  const { safeWrite } = await import('../scripts/lib/trust.mjs');
  const dir = join(BASE, 'safewrite');
  const ws = join(dir, '.codeweb');
  mkdirSync(ws, { recursive: true });
  writeFileSync(join(dir, 'victim.txt'), VICTIM);
  symlinkSync(join(dir, 'victim.txt'), join(ws, 'stats.json'));
  symlinkSync(join(dir, 'victim.txt'), join(ws, 'history.jsonl'));

  assert.throws(() => safeWrite(ws, 'stats.json', '{}'), /stats\.json.*symbolic link/);
  assert.throws(() => safeWrite(ws, 'history.jsonl', '{}\n', { append: true }), /history\.jsonl.*symbolic link/);
  assert.equal(readFileSync(join(dir, 'victim.txt'), 'utf8'), VICTIM);
  assert.ok(lstatSync(join(ws, 'stats.json')).isSymbolicLink(), 'the planted link is left for the user to inspect');

  safeWrite(ws, 'graph.json', '{"a":1}');
  safeWrite(ws, 'log.jsonl', 'one\n', { append: true });
  safeWrite(ws, 'log.jsonl', 'two\n', { append: true });
  assert.equal(readFileSync(join(ws, 'graph.json'), 'utf8'), '{"a":1}');
  assert.equal(readFileSync(join(ws, 'log.jsonl'), 'utf8'), 'one\ntwo\n');
  assert.throws(() => safeWrite(ws, '../escape.json', '{}'), /file name/);
  assert.equal(existsSync(join(dir, 'escape.json')), false);
});

test('safeWrite: refuses every write into a symlinked .codeweb directory', LINKS, async () => {
  const { safeWrite, safeRemove } = await import('../scripts/lib/trust.mjs');
  const dir = join(BASE, 'safewrite-dir');
  const outside = join(dir, 'outside');
  writeTree(outside, { 'pending-card.json': '{}' });
  symlinkSync(outside, join(dir, '.codeweb'), 'dir');
  const before = snapshot(outside);

  assert.throws(() => safeWrite(join(dir, '.codeweb'), 'stats.json', '{}'), /\.codeweb.*symbolic link/);
  assert.throws(() => safeWrite(join(dir, '.codeweb'), 'history.jsonl', '{}\n', { append: true }), /symbolic link/);
  assert.throws(() => safeRemove(join(dir, '.codeweb'), 'pending-card.json'), /symbolic link/);
  assert.deepEqual(snapshot(outside), before);
});

test('atomicWrite: never writes through a symlinked destination or a planted temp link', LINKS, async () => {
  const { atomicWrite } = await import('../scripts/lib/cli.mjs');
  const dir = join(BASE, 'atomic');
  mkdirSync(dir);
  writeFileSync(join(dir, 'victim.txt'), VICTIM);
  // a destination link to a non-regular target used to be written THROUGH (statSync followed it)
  symlinkSync(join(dir, 'victim.txt'), join(dir, 'out.json'));
  assert.throws(() => atomicWrite(join(dir, 'out.json'), '{}'), /symbolic link/);
  assert.equal(readFileSync(join(dir, 'victim.txt'), 'utf8'), VICTIM);
  // the pid-named temp file is predictable; a planted link there must not be followed
  symlinkSync(join(dir, 'victim.txt'), join(dir, `graph.json.${process.pid}.tmp`));
  atomicWrite(join(dir, 'graph.json'), '{"ok":1}');
  assert.equal(readFileSync(join(dir, 'graph.json'), 'utf8'), '{"ok":1}');
  assert.equal(readFileSync(join(dir, 'victim.txt'), 'utf8'), VICTIM);
});

test('confinePath: an in-root symlink leaf dangling outside the root is refused (T1.3 note c)', LINKS, async () => {
  const { confinePath } = await import('../scripts/lib/trust.mjs');
  const root = join(BASE, 'confine', 'root');
  const outside = join(BASE, 'confine', 'outside');
  mkdirSync(root, { recursive: true });
  mkdirSync(outside, { recursive: true });
  symlinkSync(join(outside, 'not-yet.json'), join(root, 'dangling-out.json'));
  symlinkSync(join(outside, 'missing-dir'), join(root, 'dangling-dir'), 'dir');
  symlinkSync(join(root, 'later.json'), join(root, 'dangling-in.json'));

  assert.equal(confinePath(root, 'dangling-out.json'), null, 'a dangling link that points outside is refused');
  assert.equal(confinePath(root, 'dangling-dir/x.json'), null, 'a path below a dangling link that points outside is refused');
  assert.equal(confinePath(root, 'dangling-in.json'), join(root, 'later.json'), 'a dangling link inside the root resolves to where a write would land');
  assert.equal(confinePath(root, 'plain/new.json'), join(root, 'plain', 'new.json'), 'a not-yet-existing path is still allowed');
});

// ---- serve.mjs ------------------------------------------------------------------------------

function startServe(dir) {
  return new Promise((resolveP, reject) => {
    const child = spawn(process.execPath, [script('serve.mjs'), dir, '--port', '0'], { stdio: ['ignore', 'pipe', 'pipe'] });
    let buf = '';
    child.stdout.on('data', (d) => {
      buf += d;
      const m = /127\.0\.0\.1:(\d+)/.exec(buf);
      if (m) resolveP({ child, port: Number(m[1]) });
    });
    child.on('exit', (code) => reject(new Error(`serve exited ${code}`)));
  });
}

test('SEC-10: serve refuses a request whose path resolves through a symlink to outside its root', LINKS, async () => {
  const dir = join(BASE, 'serve');
  const ws = join(dir, '.codeweb');
  // T1.8 (CLI-13) serves only report.html and report.md, so the links use those names: the
  // realpath check must still refuse an allowlisted name whose target leaves the root.
  writeTree(dir, { 'secret.env': 'SECRET=hunter2\n', '.codeweb/sub/in.html': 'inside' });
  symlinkSync(join(dir, 'secret.env'), join(ws, 'report.md'));
  symlinkSync(dirname(ws), join(ws, 'up'), 'dir');
  symlinkSync(join(ws, 'sub', 'in.html'), join(ws, 'report.html'));
  const { child, port } = await startServe(ws);
  try {
    const get = async (p) => { const res = await fetch(`http://127.0.0.1:${port}${p}`); return { status: res.status, body: await res.text() }; };
    const leaf = await get('/report.md');
    assert.equal(leaf.status, 403);
    assert.doesNotMatch(leaf.body, /hunter2/);
    const viaDir = await get('/up/secret.env');
    assert.notEqual(viaDir.status, 200);
    assert.doesNotMatch(viaDir.body, /hunter2/);
    const inRoot = await get('/report.html');
    assert.equal(inRoot.status, 200, 'a link that stays inside the root still serves');
    assert.equal(inRoot.body, 'inside');
  } finally { child.kill(); }
});

// ---- hard links, the gate's history ledger, clean refusals --------------------------------------

test('safeWrite: an append refuses a file with more than one hard link', async () => {
  const { safeWrite } = await import('../scripts/lib/trust.mjs');
  const dir = join(BASE, 'hardlink');
  const ws = join(dir, '.codeweb');
  mkdirSync(ws, { recursive: true });
  writeFileSync(join(dir, 'victim.txt'), VICTIM);
  linkSync(join(dir, 'victim.txt'), join(ws, 'history.jsonl'));

  assert.throws(() => safeWrite(ws, 'history.jsonl', '{}\n', { append: true }), /history\.jsonl.*2 hard links/);
  assert.equal(readFileSync(join(dir, 'victim.txt'), 'utf8'), VICTIM);
  // a whole-file write renames over the name: the other link keeps its bytes
  safeWrite(ws, 'history.jsonl', 'fresh\n');
  assert.equal(readFileSync(join(dir, 'victim.txt'), 'utf8'), VICTIM);
  assert.equal(readFileSync(join(ws, 'history.jsonl'), 'utf8'), 'fresh\n');
});

// The gate Action passes `--history codeweb-gate-history.jsonl` inside the PR checkout, so a PR
// can commit that file as a symlink (or the cache can restore a hard link).
function gateRepo(name) {
  const repo = join(BASE, name, 'repo');
  writeTree(repo, { 'src/a.js': SRC['core/util.js'] });
  const git = (...args) => {
    const r = spawnSync('git', ['-C', repo, ...args], { encoding: 'utf8' });
    if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`);
    return r.stdout.trim();
  };
  const id = fixtureGitIdentity();
  git('init', '-q'); git('config', 'user.email', id.email); git('config', 'user.name', id.name); git('config', 'commit.gpgsign', 'false');
  git('add', '-A'); git('commit', '-q', '-m', 'base');
  return { repo, base: git('rev-parse', 'HEAD') };
}
const hasGit = spawnSync('git', ['--version'], { encoding: 'utf8' }).status === 0;

test('SEC-06: the gate refuses a symlinked history ledger; the verdict and the victim are unchanged', { skip: (!hasGit && 'git not available') || LINKS.skip }, () => {
  const { repo, base } = gateRepo('gate-symlink');
  const victim = join(BASE, 'gate-symlink', 'victim.txt');
  writeFileSync(victim, VICTIM);
  symlinkSync(victim, join(repo, 'codeweb-gate-history.jsonl'));

  const r = runNode(script('ci-gate.mjs'), ['--base', base, '--repo', repo, '--target', 'src', '--history', join(repo, 'codeweb-gate-history.jsonl')]);

  assert.equal(r.status, 0, `the ledger never changes the verdict: ${r.stderr}`);
  assert.match(r.stderr, /gate history not recorded: .*symbolic link/);
  assert.equal(readFileSync(victim, 'utf8'), VICTIM);
});

test('SEC-06: the gate refuses a hard-linked history ledger', { skip: !hasGit && 'git not available' }, () => {
  const { repo, base } = gateRepo('gate-hardlink');
  const victim = join(BASE, 'gate-hardlink', 'victim.txt');
  writeFileSync(victim, VICTIM);
  linkSync(victim, join(repo, 'codeweb-gate-history.jsonl'));

  const r = runNode(script('ci-gate.mjs'), ['--base', base, '--repo', repo, '--target', 'src', '--history', join(repo, 'codeweb-gate-history.jsonl')]);

  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stderr, /gate history not recorded: .*hard links/);
  assert.equal(readFileSync(victim, 'utf8'), VICTIM);
});

test('SEC-06: refresh and annotate refuse a symlinked workspace with one line, not a stack trace', LINKS, () => {
  const root = join(BASE, 'clean-refusal');
  const repo = join(root, 'repo');
  writeTree(repo, SRC);
  const m = runNode(script('run.mjs'), [repo]);
  assert.equal(m.status, 0, m.stderr);
  const outside = join(root, 'outside-ws');
  renameSync(join(repo, '.codeweb'), outside);
  symlinkSync(outside, join(repo, '.codeweb'), 'dir');
  const before = snapshot(outside);

  const refresh = runNode(script('refresh.mjs'), [join(repo, '.codeweb', 'graph.json')]);
  const annotate = runNode(script('annotate.mjs'), ['--suppress', 'some-fingerprint', '--dir', join(repo, '.codeweb')]);

  for (const [name, r] of [['refresh', refresh], ['annotate', annotate]]) {
    assert.equal(r.status, 2, `${name}: ${r.stderr}`);
    assert.match(r.stderr, /symbolic link/, name);
    assert.doesNotMatch(r.stderr, /\n\s+at /, `${name} prints no stack trace`);
  }
  assert.deepEqual(snapshot(outside), before);
});

// The agent, not the user, chooses codeweb_map's `out`. An out naming a symlinked `.codeweb` gets the
// default rule: refused, even when the link points at a directory inside the repo (which passes
// T1.3's root confinement), so the map never lands in the link target.
test('SEC-06: codeweb_map refuses an explicit out that names a symlinked .codeweb', LINKS, () => {
  const repo = join(BASE, 'mcp-out', 'repo');
  writeTree(repo, SRC);
  mkdirSync(join(repo, 'elsewhere'));
  writeFileSync(join(repo, 'elsewhere', 'keep.txt'), VICTIM);
  symlinkSync(join(repo, 'elsewhere'), join(repo, '.codeweb'), 'dir');
  const before = snapshot(join(repo, 'elsewhere'));

  const msgs = [
    { jsonrpc: '2.0', id: 0, method: 'initialize', params: {} },
    { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'codeweb_map', arguments: { target: repo, out: join(repo, '.codeweb') } } },
  ];
  const r = spawnSync(process.execPath, [script('mcp-server.mjs')], {
    cwd: repo, encoding: 'utf8', timeout: 120_000,
    env: { ...process.env, CODEWEB_NO_AUTOREFRESH: '1', CODEWEB_ALLOW_PATHS: '' },
    input: msgs.map((m) => JSON.stringify(m)).join('\n') + '\n',
  });
  const reply = (r.stdout || '').split('\n').filter(Boolean).map((l) => JSON.parse(l)).find((m) => m.id === 1);
  const text = (reply?.result?.content || []).map((c) => c.text).join('\n');

  assert.equal(reply?.result?.isError, true, `expected a refusal, got: ${text.slice(0, 300)}`);
  assert.match(text, /\.codeweb is a symbolic link/);
  assert.deepEqual(snapshot(join(repo, 'elsewhere')), before, 'nothing landed in the link target');
});
