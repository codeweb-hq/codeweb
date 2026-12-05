// codeweb test harness — dependency-free subprocess + fixture utilities.
// The engine scripts are monolithic run-on-import CLIs, so we characterize them by running the
// REAL shipped artifacts as child processes against crafted fixtures and asserting on their
// outputs (fragment.json / graph.json / overlap.md + the stderr banners). No engine refactor,
// no mocks: what ships is exactly what's tested.

import { spawnSync, execFile } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { basename, dirname, join, resolve } from 'node:path';
import { stampOrigin } from '../scripts/lib/trust.mjs';

// T6.2: the MCP server takes its project from CLAUDE_PROJECT_DIR before its cwd. The gate also runs inside Claude Code hooks, where CLAUDE_PROJECT_DIR is the checkout, and
// every child would inherit it. Tests that need a project variable pass it explicitly.
delete process.env.CLAUDE_PROJECT_DIR;

// SEC-02 (T1.6 R7): ~/.codeweb holds the per-user key that vouches for maps, so a test run must
// never touch the developer's real one, and parallel test files must share ONE home (each file's
// maps and hooks have to agree on the key). Every test file imports this module, which points
// HOME and USERPROFILE at a temp directory shared by the whole run: named after the test runner's
// pid (each file's parent), a SIBLING of the fixture temp dirs, never a parent of them, so the
// workspace walk's home rule never applies to fixtures. Child processes inherit it through
// process.env. CODEWEB_TEST_HOME overrides the location.
export const TEST_HOME = (() => {
  const want = process.env.CODEWEB_TEST_HOME || join(tmpdir(), `codeweb-test-home-${process.ppid}`);
  let home = want;
  try {
    mkdirSync(want, { recursive: true, mode: 0o700 });
    const st = statSync(want);
    if (!st.isDirectory() || (typeof process.getuid === 'function' && st.uid !== process.getuid())) home = mkdtempSync(join(tmpdir(), 'codeweb-test-home-'));
  } catch { home = mkdtempSync(join(tmpdir(), 'codeweb-test-home-')); }
  process.env.CODEWEB_TEST_HOME = home;
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  return home;
})();

export const TESTS_DIR = dirname(fileURLToPath(import.meta.url));
export const PLUGIN_ROOT = resolve(TESTS_DIR, '..');
export const SCRIPTS = join(PLUGIN_ROOT, 'scripts');
export const script = (name) => join(SCRIPTS, name);

// Synthetic repositories must stay hermetic without disabling user-level Git hooks. Reuse the
// current checkout's approved identity when one exists; CI has no local identity guard and uses
// the non-personal fallback. Never print the resolved identity or write it to a tracked file.
// Fixture commits contain it only until cleanup removes the temporary repository.
export function fixtureGitIdentity() {
  const options = { cwd: PLUGIN_ROOT, encoding: 'utf8' };
  const name = spawnSync('git', ['config', '--get', 'user.name'], options);
  const email = spawnSync('git', ['config', '--get', 'user.email'], options);
  if (name.status === 0 && email.status === 0 && name.stdout.trim() && email.stdout.trim()) {
    return { name: name.stdout.trim(), email: email.stdout.trim() };
  }
  return { name: 'Codeweb Test', email: 'codeweb-test@example.invalid' };
}

// Run a node script as a child process. Never throws on non-zero exit — returns the full result
// so tests can assert on status/stdout/stderr explicitly.
export function runNode(scriptPath, args = [], { env = {}, cwd = PLUGIN_ROOT } = {}) {
  const r = spawnSync(process.execPath, [scriptPath, ...args], {
    cwd,
    env: { ...process.env, ...env },
    encoding: 'utf8',
    maxBuffer: 1 << 28,
  });
  return { status: r.status, stdout: r.stdout || '', stderr: r.stderr || '', error: r.error };
}

// Async sibling of runNode — same contract (resolves {status, stdout, stderr}, never rejects;
// status from error.code ?? 1 on failure), built on execFile so that awaited-in-parallel calls
// actually OVERLAP: node:test subtests only run concurrently when their bodies yield, and
// spawnSync bodies serialize even under {concurrency}. Round 2, finding #6.
// stdin is closed at once, as spawnSync does, so a child that reads until EOF (a regressed
// `codeweb-mcp --help` starts the server) exits instead of hanging the suite. The kill timeout is a
// hang guard for anything else, not a timing assertion.
export const ASYNC_HANG_GUARD_MS = 180_000;
export function runNodeAsync(scriptPath, args = [], { env = {}, cwd = PLUGIN_ROOT } = {}) {
  return new Promise((res) => {
    const child = execFile(process.execPath, [scriptPath, ...args], {
      cwd,
      env: { ...process.env, ...env }, // the same merge as runNode — children keep PATH/CODEWEB_* vars
      encoding: 'utf8',
      maxBuffer: 1 << 28,
      timeout: ASYNC_HANG_GUARD_MS,
      killSignal: 'SIGKILL',
    }, (error, stdout, stderr) => {
      res({ status: error ? (error.code ?? 1) : 0, stdout: stdout || '', stderr: stderr || '', error: error || undefined });
    });
    child.stdin.end();
  });
}

// MCP-09/SEC-11: the MCP server confines path arguments to its cwd (plus CODEWEB_ALLOW_PATHS).
// Suites whose fixtures live in tmpDir() and whose server runs from the repo opt the temp
// directory in, exactly as a user would for a directory outside the project.
export const MCP_ALLOW_TMP = { CODEWEB_ALLOW_PATHS: tmpdir() };

// Create a unique temp dir (auto-unique via mkdtemp); caller cleans up with cleanup().
export function tmpDir(prefix = 'codeweb-') {
  return mkdtempSync(join(tmpdir(), prefix));
}

export function cleanup(dir) {
  try { rmSync(dir, { recursive: true, force: true }); } catch { /* best-effort */ }
}

// Write a {relpath: content} map into a directory tree, creating parent dirs as needed.
export function writeTree(root, files) {
  for (const [rel, content] of Object.entries(files)) {
    const abs = join(root, rel);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, content);
  }
  return root;
}

export function readJSON(path) {
  return JSON.parse(readFileSync(path, 'utf8'));
}

// Parse the extractor's stderr banner for the ambiguous-drop counter.
// Banner shape: "...; dropped N ambiguous bare-call edges"
export function ambiguousDropped(stderr) {
  const m = /dropped (\d+) ambiguous/.exec(stderr);
  return m ? Number(m[1]) : null;
}

// T3.1: bare calls dropped for lack of import/package evidence ("…, N unresolved (no import…").
export function unresolvedDropped(stderr) {
  const m = /, (\d+) unresolved \(no import/.exec(stderr);
  return m ? Number(m[1]) : 0;
}

// In-degree of a node id within a fragment/graph edge list (call edges by default).
export function indegree(edges, id, kind = null) {
  return edges.filter((e) => e.to === id && (kind == null || e.kind === kind)).length;
}

export function hasEdge(edges, from, to, kind = null) {
  return edges.some((e) => e.from === from && e.to === to && (kind == null || e.kind === kind));
}

// SEC-02: the hooks and the MCP server serve only a graph this machine built (lib/trust.mjs
// provenance: an HMAC in .codeweb/.origin keyed by ~/.codeweb/key). A fixture that writes graph
// JSON by hand vouches for it the way build-report does, with the same per-user key the spawned
// hooks and servers read (they inherit HOME). Returns the path.
export function stampGraph(path) {
  const abs = resolve(path);
  if (!stampOrigin(dirname(abs), basename(abs))) throw new Error(`could not stamp ${abs}`);
  return path;
}
