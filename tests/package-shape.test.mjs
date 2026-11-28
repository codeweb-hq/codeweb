// Spec J (docs/specs/reach-surfaces.md): the npm package is publish-ready — reach beyond the
// Claude plugin marketplace to every MCP client (`npx codeweb`, `codeweb-mcp`).
//
// P1: manifest shape — not private, bins exist with shebangs, files whitelist entries exist,
//     zero runtime dependencies (the standing stance).
// P2: `npm pack --dry-run` (offline) ships the engine + plugin surfaces and none of the
//     repo-only trees (bench/site/docs/tests).
// P3: the real packed artifact installs offline without optional dependencies, and every
//     installed bin answers --help.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { PLUGIN_ROOT, cleanup, tmpDir, writeTree, fixtureGitIdentity } from './helpers.mjs';
import { SUBCOMMANDS } from '../scripts/lib/commands.mjs';

const pkg = JSON.parse(readFileSync(join(PLUGIN_ROOT, 'package.json'), 'utf8'));

test('P1: manifest is publishable — bins, files, no runtime deps, not private', () => {
  assert.ok(!pkg.private, 'private flag removed');
  assert.ok(pkg.publishConfig?.access === 'public');
  for (const [name, rel] of Object.entries(pkg.bin || {})) {
    const p = join(PLUGIN_ROOT, rel);
    assert.ok(existsSync(p), `bin ${name} -> ${rel} exists`);
    assert.match(readFileSync(p, 'utf8').slice(0, 30), /^#!\/usr\/bin\/env node/, `${rel} carries a shebang`);
  }
  assert.ok(Object.keys(pkg.bin || {}).includes('codeweb-mcp'), 'the MCP server ships as a bin for non-Claude clients');
  // Negation entries (ADR-0001c: "!scripts/check" keeps harness files out of the tarball)
  // must point at a real path too — a negation for a ghost file is a manifest bug.
  for (const f of pkg.files || []) {
    const rel = f.startsWith('!') ? f.slice(1) : f;
    if (/[?*\[\]{}]/.test(rel)) {
      assert.ok(f.startsWith('!'), 'glob exclusions are verified by the packed-artifact tests');
    } else assert.ok(existsSync(join(PLUGIN_ROOT, rel)), `files entry exists: ${f}`);
  }
  assert.deepEqual(pkg.dependencies || {}, {}, 'zero runtime dependencies — the stance holds');
  assert.ok(pkg.optionalDependencies?.['web-tree-sitter'], 'the AST tier stays optional');
});

test('P2: npm pack ships engine + plugin surfaces, excludes repo-only trees', () => {
  // Platform-honest spawn: on windows npm is npm.cmd — a bare 'npm' is ENOENT (status null), and
  // .cmd files need a shell since Node's CVE-2024-27980 hardening. Assertions unchanged.
  const WIN = process.platform === 'win32';
  const r = spawnSync(WIN ? 'npm.cmd' : 'npm', ['pack', '--dry-run', '--json'], { cwd: PLUGIN_ROOT, encoding: 'utf8', maxBuffer: 1 << 26, shell: WIN });
  assert.equal(r.status, 0, r.stderr);
  const files = JSON.parse(r.stdout)[0].files.map((f) => f.path);
  for (const must of ['scripts/mcp-server.mjs', 'scripts/run.mjs', 'scripts/extract-symbols.mjs', '.claude-plugin/plugin.json', 'hooks/hooks.json', 'LICENSE', 'README.md']) {
    assert.ok(files.includes(must), `tarball carries ${must}`);
  }
  for (const banned of ['bench/', 'site/', 'docs/', 'tests/', 'assets/', 'spike/']) {
    assert.ok(!files.some((f) => f.startsWith(banned)), `tarball excludes ${banned}`);
  }
  assert.ok(!files.some((f) => f.includes('/__pycache__/') || f.endsWith('.pyc')), 'compiled harness caches must not ship');
  // ADR-0001c: the harness layer is dev tooling — nothing shell/Python ships in the
  // "zero deps, runs 100% locally" package.
  for (const harness of ['scripts/check', 'scripts/spec_lint.py', 'scripts/hook-check', 'scripts/hook-protect']) {
    assert.ok(!files.includes(harness), `tarball excludes harness file ${harness}`);
  }
});

test('P3: packed release installs offline and each installed bin answers --help', () => {
  const packDir = tmpDir('codeweb-pack-');
  const prefix = tmpDir('codeweb-install-');
  const WIN = process.platform === 'win32';
  const npm = WIN ? 'npm.cmd' : 'npm';
  const spawnOptions = {
    cwd: PLUGIN_ROOT,
    encoding: 'utf8',
    maxBuffer: 1 << 26,
    shell: WIN,
    env: {
      ...process.env,
      npm_config_audit: 'false',
      npm_config_fund: 'false',
    },
  };

  try {
    const packed = spawnSync(
      npm,
      ['pack', '--json', '--pack-destination', packDir],
      spawnOptions,
    );
    assert.equal(packed.status, 0, packed.stderr);
    const tarball = join(packDir, JSON.parse(packed.stdout)[0].filename);

    const installed = spawnSync(
      npm,
      [
        'install',
        '--offline',
        '--ignore-scripts',
        '--omit=optional',
        '--no-audit',
        '--no-fund',
        '--prefix',
        prefix,
        tarball,
      ],
      spawnOptions,
    );
    assert.equal(installed.status, 0, installed.stderr);

    for (const name of Object.keys(pkg.bin || {})) {
      const installedBin = join(
        prefix,
        'node_modules',
        '.bin',
        WIN ? `${name}.cmd` : name,
      );
      const help = spawnSync(installedBin, ['--help'], {
        ...spawnOptions,
        cwd: prefix,
      });
      assert.equal(
        help.status,
        0,
        `${name} --help failed after offline installation\n${help.stderr}`,
      );
      assert.match(help.stdout, new RegExp(`^usage: ${name}( |$)`, 'm'), `${name} --help prints its usage line`);
    }
    // T7.1 (CLI-06/07/08): the installed front door answers --version and help, and every
    // subcommand answers --help with a usage line naming `codeweb <subcommand>`.
    const front = (...args) => spawnSync(join(prefix, 'node_modules', '.bin', WIN ? 'codeweb.cmd' : 'codeweb'), args, { ...spawnOptions, cwd: prefix });
    const version = front('--version');
    assert.equal(version.status, 0, version.stderr);
    assert.equal(version.stdout.trim(), pkg.version, 'installed codeweb --version prints the package version');
    const overview = front('help');
    assert.equal(overview.status, 0, overview.stderr);
    for (const { name } of SUBCOMMANDS) {
      assert.match(overview.stdout, new RegExp(`^  ${name} `, 'm'), `codeweb help lists ${name}`);
      const sub = front(name, '--help');
      assert.equal(sub.status, 0, `installed codeweb ${name} --help: ${sub.stderr}`);
      assert.match(sub.stdout.split('\n')[0], new RegExp(`^usage: codeweb ${name}( |$)`), `installed codeweb ${name} --help usage line`);
    }
    const doctor = spawnSync(process.execPath, [join(prefix, 'node_modules', '@ghostlygawd', 'codeweb', 'bin', 'codeweb.mjs'), prefix, '--doctor', '--json'], {
      ...spawnOptions, shell: false, cwd: prefix, env: { ...spawnOptions.env, CODEWEB_WS: '' },
    });
    assert.equal(doctor.status, 2, 'the installed doctor reports an unmapped target');
    const localDiagnosis = JSON.parse(doctor.stdout);
    assert.equal(localDiagnosis.installation.kind, 'packaged');
    assert.equal(localDiagnosis.parsers.ast.ts, false, 'offline install omits optional AST runtime');
    assert.equal(localDiagnosis.parsers.regex, true, 'zero-dependency fallback remains available');
    // P3 exercises the shipped package entry, outside the checkout and without optional deps.
    const project = join(prefix, 'fixture');
    const body = 'export function compute(x) {\n let total = 0;\n for (let i = 0; i < x; i++) {\n  if (i % 2) total += i * 3;\n  else total -= i;\n }\n const scaled = total * 2 + 7;\n return scaled > 100 ? scaled - 100 : scaled;\n}\n';
    writeTree(project, {'src/a.js': body, 'src/caller.js': 'import { compute } from "./a.js";\nexport function caller(x) { return compute(x); }\n'});
    const bin = join(prefix, 'node_modules', '.bin', WIN ? 'codeweb.cmd' : 'codeweb');
    const run = (...args) => spawnSync(bin, args, {...spawnOptions, cwd: project, env: {...spawnOptions.env, CODEWEB_WS: ''}});
    for (const client of ['claude','cursor','windsurf','gemini','codex']) {
      const result = run('setup','--client',client,'--json');
      assert.equal(result.status,0,result.stderr);
      const setup = JSON.parse(result.stdout);
      assert.equal(setup.recipe.id,client); assert.equal(setup.written,false);
    }
    const mapped = run('src','--out-dir','.codeweb','--json');
    assert.equal(mapped.status,0,mapped.stderr);
    const diagnosis = run('doctor','--json');
    assert.equal(diagnosis.status,0,diagnosis.stdout + diagnosis.stderr);
    const health = JSON.parse(diagnosis.stdout);
    assert.equal(health.ok,true); assert.equal(health.editorConnection,'unverified');
    assert.equal(health.checks.find(check => check.name === 'server').status,'pass');
    const graph = join(project,'.codeweb','graph.json');
    const before = join(project,'before.json');
    writeFileSync(before,readFileSync(graph));
    const html = join(project,'review.html');
    const review = run('review',graph,'--changed','a.js','--before',before,'--json','--html',html);
    assert.equal(review.status,0,review.stderr);
    const summary = JSON.parse(review.stdout);
    assert.equal(summary.analysis.status,'complete');
    assert.match(JSON.stringify(summary.review),/caller/);
    assert.match(readFileSync(html,'utf8'),/Changed symbols/);
    assert.match(readFileSync(html,'utf8'),/Affected callers/);
    if (spawnSync('git',['--version']).status === 0) {
      const git = (...args) => { const r = spawnSync('git',['-C',project,...args],{encoding:'utf8'}); assert.equal(r.status,0,r.stderr); return r.stdout.trim(); };
      git('init','-q'); const identity = fixtureGitIdentity();
      git('config','user.name',identity.name); git('config','user.email',identity.email); git('config','commit.gpgsign','false');
      git('add','src'); git('commit','-qm','base'); const base = git('rev-parse','HEAD');
      writeTree(project,{'src/b.js':body});
      const blocking = run('gate','--base',base,'--target','src');
      assert.equal(blocking.status,1,blocking.stdout + blocking.stderr);
      const advisory = run('gate','--base',base,'--target','src','--report-only');
      assert.equal(advisory.status,0,advisory.stdout + advisory.stderr);
      assert.match(advisory.stdout,/regression type/);
      const broken = run('gate','--base','missing-ref','--target','src','--report-only');
      assert.equal(broken.status,2,broken.stdout + broken.stderr);
    }
  } finally {
    cleanup(packDir);
    cleanup(prefix);
  }
});


test('P4: package exclusions reject generated Python bytecode even when caches exist', () => {
  const dir = tmpDir('cw-pack-caches-');
  const WIN = process.platform === 'win32';
  try {
    writeTree(dir, {
      'package.json': JSON.stringify({ name: 'codeweb-package-fixture', version: '0.0.0', files: pkg.files }),
      'scripts/engine.mjs': 'export const runtime = true;\n',
      'scripts/__pycache__/spec_lint.cpython-314.pyc': 'compiled harness sentinel',
      'scripts/nested/__pycache__/helper.pyc': 'nested compiled sentinel',
      'scripts/loose.pyc': 'loose compiled sentinel',
    });
    const r = spawnSync(WIN ? 'npm.cmd' : 'npm', ['pack', '--dry-run', '--json', '--ignore-scripts'], {
      cwd: dir, encoding: 'utf8', shell: WIN, maxBuffer: 1 << 26,
      env: { ...process.env, npm_config_cache: join(dir, 'npm-cache'), npm_config_audit: 'false', npm_config_fund: 'false' },
    });
    assert.equal(r.status, 0, r.stderr);
    const files = JSON.parse(r.stdout)[0].files.map((f) => f.path);
    assert.ok(files.includes('scripts/engine.mjs'), 'runtime control stays packaged');
    assert.ok(!files.some((f) => f.includes('/__pycache__/') || f.endsWith('.pyc')), files.join('\n'));
  } finally { cleanup(dir); }
});

// T5.5 (CLI-23, SEC-22, PRD-24, OPS-30): the tarball carries what a user runs and nothing a
// maintainer runs. Release, bench, screenshot and consistency tooling stay in the repo, grammars
// ship compressed, and the shipped CHANGELOG holds recent releases only (older history lives in
// docs/changelog-archive.md, which does not ship).
const MAINTAINER_ONLY = [
  'scripts/release.mjs', 'scripts/release-utils.mjs', 'scripts/release-steps.mjs', 'scripts/version-sync.mjs',
  'scripts/check-consistency.mjs', 'scripts/render-acquisition.mjs', 'scripts/stamp-screens.mjs',
  'scripts/screenshot.mjs', 'scripts/bench.mjs', 'scripts/bench-ts-engine.mjs', 'scripts/lib/bench-core.mjs',
  'scripts/lib/claims-check.mjs', 'CLAUDE.md',
];
const UNPACKED_BUDGET = 6 * 1024 * 1024; // PRD-24: under 6 MB, down from 19.3 MB at 0.16.1
const CHANGELOG_BUDGET = 64 * 1024;      // OPS-30: the shipped notes stay readable

function packedFiles() {
  const WIN = process.platform === 'win32';
  const r = spawnSync(WIN ? 'npm.cmd' : 'npm', ['pack', '--dry-run', '--json'], { cwd: PLUGIN_ROOT, encoding: 'utf8', maxBuffer: 1 << 26, shell: WIN });
  assert.equal(r.status, 0, r.stderr);
  return JSON.parse(r.stdout)[0];
}

test('P5: maintainer-only tooling stays out of the tarball and the unpacked size fits the budget', () => {
  const pack = packedFiles();
  const files = pack.files.map((f) => f.path);
  const leaked = MAINTAINER_ONLY.filter((f) => files.includes(f));
  assert.deepEqual(leaked, [], 'maintainer-only files must not ship');
  assert.ok(!files.some((f) => f.endsWith('.wasm')), 'grammars ship brotli-compressed (.wasm.br), not raw');
  assert.ok(pack.unpackedSize < UNPACKED_BUDGET, `unpacked size ${pack.unpackedSize} must stay under ${UNPACKED_BUDGET}`);
  const changelog = pack.files.find((f) => f.path === 'CHANGELOG.md');
  assert.ok(changelog, 'the package still carries release notes');
  assert.ok(changelog.size < CHANGELOG_BUDGET, `shipped CHANGELOG.md is ${changelog.size} bytes; move older releases to docs/changelog-archive.md`);
});

test('P6: every relative import in a shipped module resolves to a shipped file', () => {
  // The proof that the exclusions dropped nothing a user path needs: walk each shipped .mjs and
  // check every static or dynamic relative specifier lands inside the tarball.
  const files = new Set(packedFiles().files.map((f) => f.path));
  const missing = [];
  // Node ESM needs the extension, so a real module specifier ends in .mjs/.js; extension-less
  // relative strings are the extractor's own examples of user code, not imports.
  const IMPORT_RE = /(?:\bfrom\s*|\bimport\s*\(\s*|\bimport\s+)(['"])(\.{1,2}\/[^'"]+\.m?js)\1/g;
  for (const f of files) {
    if (!f.endsWith('.mjs')) continue;
    const src = readFileSync(join(PLUGIN_ROOT, f), 'utf8');
    for (const m of src.matchAll(IMPORT_RE)) {
      const target = join(f, '..', m[2]).replace(/\\/g, '/');
      if (!files.has(target)) missing.push(`${f} -> ${m[2]}`);
    }
  }
  assert.deepEqual(missing, [], 'a shipped module imports a file the tarball does not carry');
});

test('P7: every file the plugin manifests reference ships in the tarball (PLG-10: the plugin is the npm package)', () => {
  const files = new Set(packedFiles().files.map((f) => f.path));
  const refs = new Set(['.claude-plugin/plugin.json', '.codex-plugin/plugin.json']);
  const claude = JSON.parse(readFileSync(join(PLUGIN_ROOT, '.claude-plugin', 'plugin.json'), 'utf8'));
  const codex = JSON.parse(readFileSync(join(PLUGIN_ROOT, '.codex-plugin', 'plugin.json'), 'utf8'));
  const hooks = readFileSync(join(PLUGIN_ROOT, claude.hooks), 'utf8');
  refs.add(claude.hooks.replace(/^\.\//, ''));
  for (const m of hooks.matchAll(/\$\{CLAUDE_PLUGIN_ROOT\}\/([^"\\\s]+)/g)) refs.add(m[1]);
  for (const s of Object.values(claude.mcpServers || {})) for (const a of s.args || []) { const m = a.match(/\$\{CLAUDE_PLUGIN_ROOT\}\/(.+)/); if (m) refs.add(m[1]); }
  const codexMcp = codex.mcpServers.replace(/^\.\//, '');
  refs.add(codexMcp);
  for (const s of Object.values(JSON.parse(readFileSync(join(PLUGIN_ROOT, codexMcp), 'utf8')).mcpServers)) for (const a of s.args || []) refs.add(a.replace(/^\.\//, ''));
  const skillsDir = codex.skills.replace(/^\.\//, '');
  for (const dir of ['skills/', 'agents/', 'commands/', skillsDir]) assert.ok([...files].some((f) => f.startsWith(dir)), `tarball carries ${dir}`);
  const missing = [...refs].filter((r) => !files.has(r));
  assert.deepEqual(missing, [], 'a plugin manifest references a file the npm package does not carry');
});
