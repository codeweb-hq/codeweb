// T3.1 (ENG-31, ENG-03): a bare name resolves to another file's definition only with evidence in
// the calling file — an import or require binding it, a wildcard/star import from the defining
// file, or the language's own package visibility (Go: same directory; Java/C#/Kotlin: same
// directory or an import). Without evidence the call stays unwired and the file gets an
// `unresolved-identifier` diagnostic, so a gate sees "deleted but still referenced". Resolution
// stays inside the caller's language family, never reaches another owner's method from a bare
// call, skips per-language builtins, and `.d.ts` files have no outgoing calls.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { runNode, script, tmpDir, cleanup, writeTree, hasEdge, fixtureGitIdentity } from './helpers.mjs';
import { runExtract } from '../scripts/extract-symbols.mjs';

async function extract(files) {
  const dir = tmpDir('codeweb-evidence-');
  try {
    writeTree(dir, files);
    const { fragment } = await runExtract({ path: dir, target: 'evidence', ctags: false });
    return fragment;
  } finally { cleanup(dir); }
}
const idFile = (id) => id.slice(0, id.lastIndexOf(':'));
const ext = (f) => f.slice(f.lastIndexOf('.') + 1);
const codes = (frag) => Object.values(frag.meta.analysis.files || {}).flat().map((e) => e[0]).sort();

const DEL = {
  'package.json': '{"name":"del","type":"module"}\n',
  'a.js': 'export function sumList(xs) { return xs.reduce((s, x) => s + x, 0); }\n',
  'b.js': 'export function runB(xs) { return sumList(xs); }\n',
  'c.js': "import { sumList } from './d';\nexport function runC(xs) { return sumList(xs); }\n",
  'd.js': 'export function other(xs) { return xs; }\n',
  'e.js': "import { sumList } from 'some-pkg';\nexport function runE(xs) { return sumList(xs); }\n",
};

test('del/: an undeclared, unimported name does not resolve to another module (ENG-31)', async () => {
  const frag = await extract(DEL);
  assert.ok(!hasEdge(frag.edges, 'b.js:runB', 'a.js:sumList'), 'runB never imported sumList');
  assert.ok(!hasEdge(frag.edges, 'c.js:runC', 'a.js:sumList'), "runC imported sumList from ./d, which does not export it");
  assert.ok(!hasEdge(frag.edges, 'e.js:runE', 'a.js:sumList'), 'an external import stays unwired');
  assert.equal(frag.meta.analysis.status, 'incomplete');
  assert.deepEqual(codes(frag), ['unresolved-identifier', 'unresolved-import']);
  const byFile = Object.fromEntries(Object.entries(frag.meta.analysis.files).map(([f, l]) => [f, l.map((e) => e[0])]));
  assert.deepEqual(byFile, { 'b.js': ['unresolved-identifier'], 'c.js': ['unresolved-import'] });
});

test('an import binding is still evidence: named, renamed, require, and an unresolvable alias that names the file', async () => {
  const frag = await extract({
    'package.json': '{"name":"ok"}\n',
    'lib/sum.js': 'export function sumList(xs) { return xs.length; }\nexport function other() { return 1; }\n',
    'named.js': "import { sumList } from './lib/sum.js';\nexport function a(xs) { return sumList(xs); }\n",
    'renamed.js': "import { sumList as total } from './lib/sum.js';\nexport function b(xs) { return total(xs); }\n",
    'req.js': "const { sumList } = require('./lib/sum.js');\nfunction c(xs) { return sumList(xs); }\nmodule.exports = { c };\n",
    // a tsconfig `paths` alias the engine cannot resolve: the specifier names the defining file
    'alias.ts': "import { sumList } from '@/lib/sum';\nexport function d(xs: number[]) { return sumList(xs); }\n",
    // the alias names a different file: not evidence for lib/sum.js
    'wrong.ts': "import { sumList } from '@/util/math';\nexport function e(xs: number[]) { return sumList(xs); }\n",
  });
  assert.ok(hasEdge(frag.edges, 'named.js:a', 'lib/sum.js:sumList', 'call'));
  assert.ok(hasEdge(frag.edges, 'renamed.js:b', 'lib/sum.js:sumList', 'call'));
  assert.ok(hasEdge(frag.edges, 'req.js:c', 'lib/sum.js:sumList', 'call'));
  assert.ok(hasEdge(frag.edges, 'alias.ts:d', 'lib/sum.js:sumList', 'call'), 'the alias specifier names lib/sum');
  assert.ok(!hasEdge(frag.edges, 'wrong.ts:e', 'lib/sum.js:sumList'), '@/util/math does not name lib/sum.js');
});

test('bm/: a bare call never reaches another file\'s owner-qualified method (ENG-03)', async () => {
  const frag = await extract({
    'a.js': 'export class Store {\n  frobnicate(x) { return x + 1; }\n}\n',
    'c.js': 'export function viaGlobal(x) { return frobnicate(x); }\n',
    'q.py': 'class Q:\n    def drain_all(self):\n        return 1\n',
    'w.py': 'def worker():\n    return drain_all()\n',
  });
  const methodEdges = frag.edges.filter((e) => idFile(e.from) !== idFile(e.to) && /\./.test(e.to.slice(e.to.lastIndexOf(':') + 1)));
  assert.deepEqual(methodEdges, []);
});

test('ml/: resolution stays in the caller\'s language family and .d.ts files make no calls (ENG-03)', async () => {
  const frag = await extract({
    'C.java': 'public class C {\n  public int compute(\n      int a, int b) {\n    return helper(a);\n  }\n}\n',
    'h.c': 'int compute(int a) { return a; }\n',
    'b.rs': 'pub fn helper(x: i32) -> i32 { x }\n',
    'a.go': 'package main\n\nfunc setOrAdd(m []int) int { return cap(m) + len(m) + output() }\n',
    'lib.d.ts': 'declare function cap(x: number): number;\ninterface Timing { reset(): void; }\n',
    'caps.ts': 'export function cap(x: number) { return x; }\nexport function len(x: string) { return x.length; }\n',
    't.go': 'package main\n\ntype timingCollector struct{}\n\nfunc (t *timingCollector) reset() {}\n',
    'tools/release.mjs': 'export function output() { return 1; }\n',
  });
  const cross = frag.edges.filter((e) => ['call', 'ref', 'test'].includes(e.kind) && ext(idFile(e.from)) !== ext(idFile(e.to))
    && !(['ts', 'mjs'].includes(ext(idFile(e.from))) && ['ts', 'mjs'].includes(ext(idFile(e.to)))));
  assert.deepEqual(cross, [], 'no Java->C, Java->Rust, Go->TS or .d.ts->Go edges');
  assert.deepEqual(frag.edges.filter((e) => idFile(e.from) === 'lib.d.ts' && e.kind !== 'import'), [], '.d.ts has no outgoing call edges');
});

test('Go: same-package (same directory) calls resolve; another package\'s function does not, and builtins never diagnose', async () => {
  const frag = await extract({
    'go.mod': 'module example.com/m\n',
    'pkg/a.go': 'package pkg\n\nfunc Run() int { return helper(1) + len("x") }\n',
    'pkg/b.go': 'package pkg\n\nfunc helper(x int) int { return x }\n',
    'other/c.go': 'package other\n\nfunc Use() int { return helper(2) }\n',
    'util/len.go': 'package util\n\nfunc len(s string) int { return 0 }\n',
    'internal/tests/util/util.go': 'package util\n\nfunc ToAny(x int) int { return x }\n',
    'gen/a_test.go': 'package gen_test\n\nimport (\n\t"testing"\n\t. "example.com/m/internal/tests/util"\n)\n\nfunc TestA(t *testing.T) { ToAny(1) }\n',
  });
  assert.ok(hasEdge(frag.edges, 'gen/a_test.go:TestA', 'internal/tests/util/util.go:ToAny'), 'a dot-import puts the package in scope');
  assert.ok(hasEdge(frag.edges, 'pkg/a.go:Run', 'pkg/b.go:helper', 'call'), 'same directory = same package');
  assert.ok(!hasEdge(frag.edges, 'other/c.go:Use', 'pkg/b.go:helper'), 'another package needs a qualified call');
  assert.ok(!hasEdge(frag.edges, 'pkg/a.go:Run', 'util/len.go:len'), 'the len builtin is not util.len');
  const files = Object.keys(frag.meta.analysis.files || {});
  assert.ok(!files.includes('pkg/a.go'), 'a builtin call is not an unresolved identifier');
  assert.ok(files.includes('other/c.go'), 'an unexplained cross-package name is diagnosed');
});

test('Java: same-package and imported classes resolve; an unimported class in another package does not', async () => {
  const frag = await extract({
    'src/com/acme/a/Main.java': 'package com.acme.a;\n\nimport com.acme.b.Imported;\n\npublic class Main {\n  public void run() {\n    new Sibling();\n    new Imported();\n    new Stray();\n  }\n}\n',
    'src/com/acme/a/Sibling.java': 'package com.acme.a;\n\npublic class Sibling {\n}\n',
    'src/com/acme/b/Imported.java': 'package com.acme.b;\n\npublic class Imported {\n}\n',
    'src/com/acme/c/Stray.java': 'package com.acme.c;\n\npublic class Stray {\n}\n',
  });
  assert.ok(hasEdge(frag.edges, 'src/com/acme/a/Main.java:Main.run', 'src/com/acme/a/Sibling.java:Sibling'), 'same package');
  assert.ok(hasEdge(frag.edges, 'src/com/acme/a/Main.java:Main.run', 'src/com/acme/b/Imported.java:Imported'), 'single-type import');
  assert.ok(!hasEdge(frag.edges, 'src/com/acme/a/Main.java:Main.run', 'src/com/acme/c/Stray.java:Stray'), 'no import, other package');
});

test('Python: a star import or an import naming the module is evidence; a bare name with neither is not', async () => {
  const frag = await extract({
    'pkg/__init__.py': '',
    'pkg/helpers.py': 'def tidy(x):\n    return x\n\ndef polish(x):\n    return x\n',
    'pkg/star.py': 'from .helpers import *\n\ndef use_star(x):\n    return tidy(x)\n',
    'pkg/bare.py': 'def use_bare(x):\n    return polish(x)\n',
    'pkg/builtin.py': 'def use_builtin(x):\n    return len(x)\n',
    'pkg/len_impl.py': 'def len(x):\n    return 0\n',
  });
  assert.ok(hasEdge(frag.edges, 'pkg/star.py:use_star', 'pkg/helpers.py:tidy', 'call'), 'star import from the defining file');
  assert.ok(!hasEdge(frag.edges, 'pkg/bare.py:use_bare', 'pkg/helpers.py:polish'), 'no import');
  assert.ok(!hasEdge(frag.edges, 'pkg/builtin.py:use_builtin', 'pkg/len_impl.py:len'), 'len is the builtin');
  assert.deepEqual(Object.keys(frag.meta.analysis.files || {}).filter((f) => f !== 'pkg/__init__.py'), ['pkg/bare.py']);
});

test('Rust: `use` and a module or type path are evidence; a std path is not', async () => {
  const frag = await extract({
    'Cargo.toml': '[package]\nname = "r"\n',
    'src/util.rs': 'pub fn helper(x: i32) -> i32 { x }\n\npub struct Sunk;\n\nimpl Sunk {\n    pub fn from_sink(x: i32) -> i32 { x }\n    pub fn stderr() -> i32 { 2 }\n}\n',
    'src/a.rs': 'use crate::util::helper;\n\npub fn via_use() -> i32 { helper(1) }\n',
    'src/b.rs': 'pub fn via_path() -> i32 { util::helper(1) + Sunk::from_sink(2) }\n',
    'src/c.rs': 'pub fn via_std() -> i32 { std::io::stderr(); helper(3) }\n',
  });
  assert.ok(hasEdge(frag.edges, 'src/a.rs:via_use', 'src/util.rs:helper', 'call'), 'use crate::util::helper');
  assert.ok(hasEdge(frag.edges, 'src/b.rs:via_path', 'src/util.rs:helper', 'call'), 'util::helper() names the module');
  assert.ok(hasEdge(frag.edges, 'src/b.rs:via_path', 'src/util.rs:Sunk.from_sink', 'call'), 'Sunk::from_sink() names the owner');
  assert.ok(!hasEdge(frag.edges, 'src/c.rs:via_std', 'src/util.rs:Sunk.stderr'), 'std::io::stderr is not Sunk::stderr');
  assert.ok(!hasEdge(frag.edges, 'src/c.rs:via_std', 'src/util.rs:helper'), 'helper is not in scope in c.rs');
});

const hasGit = spawnSync('git', ['--version'], { encoding: 'utf8' }).status === 0;

test('delg/: ci-gate fails when a definition is deleted but still referenced (ENG-31)', { skip: hasGit ? false : 'git not available' }, () => {
  const repo = tmpDir('codeweb-delg-');
  const git = (...args) => {
    const r = spawnSync('git', ['-C', repo, ...args], { encoding: 'utf8' });
    if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`);
  };
  try {
    git('init', '-q');
    const id = fixtureGitIdentity();
    git('config', 'user.email', id.email); git('config', 'user.name', id.name); git('config', 'commit.gpgsign', 'false');
    writeTree(repo, {
      'package.json': '{"name":"delg","type":"module"}\n',
      'a.js': 'export function sumList(xs) { return xs.reduce((s, x) => s + x, 0); }\nexport function runA(xs) { return sumList(xs); }\n',
      'b.js': 'function sumList(xs) {\n  let t = 0;\n  for (const x of xs) t += x;\n  return t;\n}\nexport function runB(xs) {\n  return sumList(xs);\n}\n',
    });
    git('add', '-A'); git('commit', '-q', '-m', 'base');
    writeTree(repo, { 'b.js': 'export function runB(xs) {\n  return sumList(xs);\n}\n' });
    const r = runNode(script('ci-gate.mjs'), ['--base', 'HEAD', '--repo', repo, '--target', '.']);
    assert.notEqual(r.status, 0, `the gate must not pass a broken runB; stdout:\n${r.stdout}\nstderr:\n${r.stderr}`);
    assert.match(r.stdout + r.stderr, /b\.js:runB/, 'the gate names the broken caller');
  } finally { cleanup(repo); }
});

test('Python: a dotted base class names its module — flask.views.View is views.py:View, not a nested View elsewhere', async () => {
  const frag = await extract({
    'src/flask/__init__.py': 'from .app import Flask as Flask\n',
    'src/flask/app.py': 'class Flask:\n    pass\n',
    'src/flask/views.py': 'class View:\n    pass\n',
    'tests/test_views.py': 'import flask\nimport flask.views\n\ndef test_a():\n    class Index(flask.views.View):\n        pass\n\ndef test_b():\n    class View(object):\n        pass\n\nclass Sub(flask.Flask):\n    pass\n',
    'tests/test_np.py': 'import numpy as np\n\nclass Arr(np.View):\n    pass\n',
  });
  assert.ok(hasEdge(frag.edges, 'tests/test_views.py:Index', 'src/flask/views.py:View', 'inherit'), 'flask.views.View -> views.py');
  assert.ok(!hasEdge(frag.edges, 'tests/test_views.py:Index', 'tests/test_views.py:View'), 'not the nested View in another test');
  assert.ok(hasEdge(frag.edges, 'tests/test_views.py:Sub', 'src/flask/app.py:Flask', 'inherit'), 'flask.Flask names the flask package');
  assert.ok(!frag.edges.some((e) => e.from === 'tests/test_np.py:Arr'), 'np.View names an external module');
});

// Verifier round 1. Each test below fails if the one rule it names is removed.

test('Rust: a `use` group keeps names that contain "as" whole (fast_path, CaseMode)', async () => {
  const frag = await extract({
    'Cargo.toml': '[package]\nname = "r"\n',
    'src/a.rs': 'pub fn fast_path() -> i32 { 1 }\n\npub fn slow_path() -> i32 { 2 }\n\npub fn base_dir() -> i32 { 3 }\n',
    'src/b.rs': 'use crate::a::{fast_path, slow_path};\nuse crate::a::base_dir as root;\n\npub fn run() -> i32 { fast_path() + slow_path() + root() }\n',
  });
  assert.ok(hasEdge(frag.edges, 'src/b.rs:run', 'src/a.rs:fast_path', 'call'), 'fast_path is not "f as t_path"');
  assert.ok(hasEdge(frag.edges, 'src/b.rs:run', 'src/a.rs:slow_path', 'call'));
  assert.ok(!Object.keys(frag.meta.analysis.files || {}).includes('src/b.rs'), 'no false unresolved-identifier in b.rs');
});

test('Rust: a crate\'s own name is `crate` for its tests and examples ([package] or [lib] name, - as _)', async () => {
  const frag = await extract({
    'Cargo.toml': '[workspace]\nmembers = ["crates/*"]\n',
    'crates/matcher/Cargo.toml': '[package]\nname = "grep-matcher"\nversion = "0.1.0"\n',
    'crates/matcher/src/lib.rs': 'pub fn find_at(x: i32) -> i32 { x }\n',
    'crates/matcher/tests/t.rs': 'use grep_matcher::find_at;\n\n#[test]\nfn finds() { find_at(1); }\n',
    'crates/printer/Cargo.toml': '[package]\nname = "grep-printer"\n\n[lib]\nname = "gprint"\n',
    'crates/printer/src/lib.rs': 'pub fn emit_line(x: i32) -> i32 { x }\n',
    'crates/printer/examples/demo.rs': 'use gprint::emit_line;\n\nfn main() { emit_line(1); }\n',
    'crates/printer/examples/other.rs': 'use grep_printer::emit_line;\n\nfn other_main() { emit_line(2); }\n',
  });
  assert.ok(hasEdge(frag.edges, 'crates/matcher/tests/t.rs:finds', 'crates/matcher/src/lib.rs:find_at'), 'use grep_matcher:: names its own crate');
  assert.ok(hasEdge(frag.edges, 'crates/printer/examples/demo.rs:main', 'crates/printer/src/lib.rs:emit_line'), '[lib] name wins');
  assert.ok(!hasEdge(frag.edges, 'crates/printer/examples/other.rs:other_main', 'crates/printer/src/lib.rs:emit_line'), 'the package name is not the lib name');
});

test('an import of the owner is not evidence for its method: Store imported, frobnicate() bare (ENG-03)', async () => {
  const frag = await extract({
    'a.js': 'export class Store {\n  frobnicate(x) { return x + 1; }\n}\n',
    'c.js': "import * as store from './a.js';\nimport { Store } from './a.js';\nexport function viaGlobal(x) { return frobnicate(x) + new Store(); }\n",
    'q.py': 'class Q:\n    def drain_all(self):\n        return 1\n',
    'w.py': 'from .q import *\n\ndef worker():\n    return drain_all()\n',
  });
  assert.ok(!hasEdge(frag.edges, 'c.js:viaGlobal', 'a.js:Store.frobnicate'), 'a bare call needs a receiver to reach a method');
  assert.ok(!hasEdge(frag.edges, 'w.py:worker', 'q.py:Q.drain_all'), 'a star import exposes Q, not Q.drain_all');
});

test('Go: a same-package bare call never reaches another type\'s method', async () => {
  const frag = await extract({
    'go.mod': 'module example.com/m\n',
    'pkg/a.go': 'package pkg\n\ntype store struct{}\n\nfunc (s *store) resetAll() {}\n',
    'pkg/b.go': 'package pkg\n\nfunc Run() { resetAll() }\n',
  });
  assert.ok(!hasEdge(frag.edges, 'pkg/b.go:Run', 'pkg/a.go:store.resetAll'));
});

test('.d.ts: a declaration file that imports a name still makes no call to it', async () => {
  const frag = await extract({
    'timing.js': 'export function reset() { return 0; }\n',
    // one line, so the line-start declaration rule cannot drop it: only the .d.ts skip may
    'types.d.ts': "import { reset } from './timing.js';\nexport interface Timing { reset(): void; }\nexport declare const r: ReturnType<typeof reset>;\n",
  });
  assert.deepEqual(frag.edges.filter((e) => idFile(e.from) === 'types.d.ts' && e.kind !== 'import'), []);
});

test('JS: web and Node globals are builtins — new FormData() is not a repo call when a test defines FormData', async () => {
  const frag = await extract({
    'package.json': '{"name":"g","type":"module"}\n',
    'lib/transform.js': 'export function transformRequest(data) {\n  const b = new Blob([data]);\n  return new FormData(data) && Buffer.from(b) && new URLSearchParams(data) && new AbortController();\n}\n',
    'tests/fd.test.js': 'class FormData {}\nclass Blob {}\nclass URLSearchParams {}\nclass AbortController {}\nexport const Buffer = { from() {} };\ntest("x", () => new FormData());\n',
  });
  assert.ok(!frag.edges.some((e) => e.from === 'lib/transform.js:transformRequest' && idFile(e.to) === 'tests/fd.test.js'));
  assert.ok(!Object.keys(frag.meta.analysis.files || {}).includes('lib/transform.js'), 'a global is not an unresolved identifier');
});

test('Python: a from-import of a module that is not in the repo is external', async () => {
  const frag = await extract({
    'src/flask/__init__.py': '',
    'src/flask/cli.py': 'def get_version():\n    return "1"\n',
    'docs/conf.py': 'from pallets_sphinx_themes import get_version\n\nrelease = get_version("Flask")\n',
    'docs/local.py': 'from flask.nowhere import get_version\n\nv = get_version()\n',
  });
  assert.ok(!hasEdge(frag.edges, 'docs/conf.py:<module>', 'src/flask/cli.py:get_version'));
  const files = Object.keys(frag.meta.analysis.files || {});
  assert.ok(!files.includes('docs/conf.py'), 'an external module\'s name is not an unresolved identifier');
  assert.ok(files.includes('docs/local.py'), 'a module under an in-repo package that does not resolve stays diagnosed');
});

test('Rust: renaming the crate in Cargo.toml invalidates cached edges', async () => {
  const dir = tmpDir('codeweb-crate-cache-');
  try {
    writeTree(dir, {
      'Cargo.toml': '[package]\nname = "alpha"\n',
      'src/lib.rs': 'pub fn find_at(x: i32) -> i32 { x }\n',
      'tests/t.rs': 'use alpha::find_at;\n\n#[test]\nfn finds() { find_at(1); }\n',
      'tools/x.js': 'export function x() { return 1; }\n', // a JS file gives the run a re-export signature, which edge replay needs
    });
    const cache = `${dir}/.scan-cache.json`;
    await runExtract({ path: dir, target: 'c', ctags: false, cache }); // cold
    const warm = await runExtract({ path: dir, target: 'c', ctags: false, cache }); // records the reusable edge cache
    assert.ok(hasEdge(warm.fragment.edges, 'tests/t.rs:finds', 'src/lib.rs:find_at'));
    assert.match((await runExtract({ path: dir, target: 'c', ctags: false, cache })).banner, /edged 0\/3/, 'fixture: an unchanged run replays edges');
    writeTree(dir, { 'Cargo.toml': '[package]\nname = "beta"\n' });
    const second = (await runExtract({ path: dir, target: 'c', ctags: false, cache })).fragment;
    assert.ok(!hasEdge(second.edges, 'tests/t.rs:finds', 'src/lib.rs:find_at'), 'use alpha:: no longer names this crate');
  } finally { cleanup(dir); }
});

test('JS/TS: a method declared at the start of its line is not a call (object literal, class, interface)', async () => {
  const frag = await extract({
    'package.json': '{"name":"m","type":"module"}\n',
    'lib/adapter.js': 'export function adapter(config) { return config; }\nexport function transformRequest(d) { return d; }\n',
    'lib/schema.ts': 'export function optional() { return 1; }\nexport function clone() { return 2; }\nexport function refine() { return 3; }\n',
    'tests/api.test.js': "test('x', () => {\n  const instance = make({\n    adapter(config) {\n      return config;\n    },\n    async transformRequest(data) {\n      return data;\n    },\n  });\n});\n",
    'src/types.ts': 'export interface Schema {\n  clone(def?: string, params?: { parent: boolean }): this;\n}\nexport class Base {\n  optional(): Base {\n    return this;\n  }\n  refine(\n    check: (v: unknown) => boolean,\n  ): Base {\n    return this;\n  }\n}\n',
  });
  const files = Object.keys(frag.meta.analysis.files || {});
  assert.deepEqual(files.filter((f) => f === 'tests/api.test.js' || f === 'src/types.ts'), [], 'declarations are not unresolved calls');
  assert.ok(!frag.edges.some((e) => ['tests/api.test.js', 'src/types.ts'].includes(idFile(e.from)) && ['lib/adapter.js', 'lib/schema.ts'].includes(idFile(e.to))));
});

// T3.1 re-check: a call that is a ternary branch, with the `?` or `:` at line end, sits at line start
// and is followed by `:`. It is a call, not a method declaration.
test('JS/TS: a call written as a ternary branch at line start is still a call', async () => {
  const frag = await extract({
    'package.json': '{"name":"m","type":"module"}\n',
    'src/a.js': 'export function pick(x) { return x; }\nexport function other(x) { return -x; }\n',
    'src/b.js': "import { pick, other } from './a.js';\nexport function run(c, x) {\n  const v = c ?\n    pick(x) :\n    other(x);\n  return v;\n}\n",
    'src/c.ts': "import { pick, other } from './a.js';\nexport function run3(c: boolean, x: number): number {\n  const v = c ?\n    pick(x) :\n    other(x);\n  return v;\n}\n",
  });
  for (const caller of ['src/b.js:run', 'src/c.ts:run3']) {
    assert.ok(hasEdge(frag.edges, caller, 'src/a.js:pick', 'call'), `${caller} calls pick (a ternary branch is a call)`);
    assert.ok(hasEdge(frag.edges, caller, 'src/a.js:other', 'call'), `${caller} calls other`);
  }
});
