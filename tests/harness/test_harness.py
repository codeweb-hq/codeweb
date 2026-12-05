"""Tests of the harness itself: files present, hooks wired, the protect
hook blocking what it must, and the spec linter honest about bad specs.
This directory is part of the harness layer — operator-owned."""
import contextlib
import importlib.util
import io
import json
import os
import re
import shutil
import signal
import subprocess
import sys
import tempfile
import time
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent.parent

HARNESS_FILES = [
    "scripts/check",
    "scripts/spec_lint.py",
    "scripts/hook-check",
    "scripts/hook-protect",
    ".claude/settings.json",
    ".githooks/pre-commit",
    ".github/workflows/check.yml",
    ".github/CODEOWNERS",
]

GOOD_SPEC = """# SPEC — t
## Job
x
## Non-goals
- x
## Acceptance criteria
- **AC-1** — works | check: `true` | status: next
## Interfaces
x
## Evals
x
## Dependencies
- none
## Kill criteria
- x
"""


def _built_spec(check):
    """GOOD_SPEC with AC-1 built and checked by `check`."""
    return GOOD_SPEC.replace("check: `true` | status: next",
                             f"check: `{check}` | status: built")


def _pin_module(method_src):
    """A test module whose TestCase holds one method (source indented 4)."""
    return ("import subprocess\nimport unittest\n\n\n"
            "class TestPins(unittest.TestCase):\n    " + method_src)


def _load_spec_lint():
    spec = importlib.util.spec_from_file_location(
        "spec_lint", ROOT / "scripts" / "spec_lint.py")
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


class TestHarnessFiles(unittest.TestCase):
    def test_every_harness_file_exists(self):
        for f in HARNESS_FILES:
            self.assertTrue((ROOT / f).exists(), f"harness file missing: {f}")

    def test_pre_commit_hook_is_executable(self):
        self.assertTrue(os.access(ROOT / ".githooks" / "pre-commit", os.X_OK),
                        ".githooks/pre-commit must be executable or git "
                        "silently skips it")

    def test_hooks_are_wired_in_settings(self):
        settings = json.loads((ROOT / ".claude" / "settings.json")
                              .read_text(encoding="utf-8"))
        hooks = settings["hooks"]
        pre = json.dumps(hooks["PreToolUse"])
        post = json.dumps(hooks["PostToolUse"])
        self.assertIn("hook-protect", pre)
        self.assertIn("hook-check", post)


class GateFixture:
    """A throwaway repo that runs the real scripts/check against stub stages.

    The real gate script, spec linter, eval runner and SPEC census run; the
    consistency checker and the site builder are stubs, and the optional
    tree-sitter tier is a stub package. Each gate run takes about a second.
    """
    COPIED = ("scripts/check", "scripts/spec_lint.py", "evals/run.py",
              "tests/_census-reporter.mjs", "tests/_spec-census.mjs")
    SITE = "<p>site</p>\n"

    def __init__(self, tmp):
        self.root = Path(tmp)
        for rel in self.COPIED:
            dest = self.root / rel
            dest.parent.mkdir(parents=True, exist_ok=True)
            shutil.copy2(ROOT / rel, dest)
        self.write("SPEC.md", GOOD_SPEC)
        self.write("package.json", json.dumps({"name": "fixture", "private": True,
                   "scripts": {"test": 'node --test "tests/**/*.test.mjs"'}}))
        self.write("tests/__init__.py", "")
        self.write("tests/test_ok.py", "import unittest\n\n\n"
                   "class TestOk(unittest.TestCase):\n"
                   "    def test_ok(self):\n        pass\n")
        self.write("tests/ok.test.mjs",
                   "import test from 'node:test';\ntest('ok', () => {});\n")
        self.write("node_modules/web-tree-sitter/package.json",
                   '{"name": "web-tree-sitter", "main": "index.js"}\n')
        self.write("node_modules/web-tree-sitter/index.js", "module.exports = {};\n")
        self.write("scripts/check-consistency.mjs",
                   "console.log('check-consistency: OK');\n")
        self.write("site/build.mjs", (
            "import { mkdirSync, writeFileSync } from 'node:fs';\n"
            "import { join } from 'node:path';\n"
            "const i = process.argv.indexOf('--out');\n"
            "const out = i > 0 ? process.argv[i + 1] : 'docs';\n"
            "mkdirSync(out, { recursive: true });\n"
            f"writeFileSync(join(out, 'index.html'), {json.dumps(self.SITE)});\n"))
        self.write("docs/index.html", self.SITE)
        self.write("evals/cases/ok.json",
                   '{"id": "ok", "command": "echo hi", "expect_equals": "hi"}\n')

    def write(self, rel, text):
        dest = self.root / rel
        dest.parent.mkdir(parents=True, exist_ok=True)
        dest.write_text(text, encoding="utf-8")

    def append(self, rel, text):
        with open(self.root / rel, "a", encoding="utf-8") as fh:
            fh.write(text)

    def files(self):
        return sorted(p.relative_to(self.root).as_posix()
                      for p in self.root.rglob("*")
                      if p.is_file() and "__pycache__" not in p.parts)

    def gate(self, *args):
        env = {k: v for k, v in os.environ.items()
               if not k.startswith(("NODE_TEST", "GIT_"))}
        return subprocess.run(["sh", str(self.root / "scripts" / "check"), *args],
                              cwd=self.root, capture_output=True, text=True,
                              stdin=subprocess.DEVNULL, env=env, timeout=240)


def _stage(output):
    """The last `== n/5` banner the gate printed (the stage that failed)."""
    banners = re.findall(r"^== (\d)/5 ", output, re.M)
    return int(banners[-1]) if banners else None


class TestGateStages(unittest.TestCase):
    """QA-12 / OPS-20: the cheap, deterministic CI checks run locally."""

    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.repo = GateFixture(self._tmp.name)

    def tearDown(self):
        self._tmp.cleanup()

    def test_clean_fixture_passes(self):
        proc = self.repo.gate()
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        self.assertIn("ALL CHECKS PASSED", proc.stdout)

    def test_missing_optional_tier_fails_with_npm_ci(self):
        shutil.rmtree(self.repo.root / "node_modules")
        proc = self.repo.gate()
        out = proc.stdout + proc.stderr
        self.assertNotEqual(proc.returncode, 0, out)
        self.assertEqual(_stage(out), 3, out)
        self.assertIn("npm ci", out)

    def test_cited_test_file_that_runs_nothing_fails(self):
        self.repo.write("tests/skipped.test.mjs", "import test from 'node:test';\n"
                        "test('later', { skip: true }, () => {});\n")
        self.repo.append("SPEC.md", "\nFloor: tests/skipped.test.mjs\n")
        proc = self.repo.gate()
        out = proc.stdout + proc.stderr
        self.assertNotEqual(proc.returncode, 0, out)
        self.assertEqual(_stage(out), 3, out)
        self.assertIn("tests/skipped.test.mjs", out)

    def test_stale_site_fails_at_consistency(self):
        self.repo.append("docs/index.html", "<!-- hand edit -->\n")
        proc = self.repo.gate()
        out = proc.stdout + proc.stderr
        self.assertNotEqual(proc.returncode, 0, out)
        self.assertEqual(_stage(out), 4, out)
        self.assertIn("stale: docs/index.html", out)

    def test_missing_site_output_fails_at_consistency(self):
        (self.repo.root / "docs" / "index.html").unlink()
        proc = self.repo.gate()
        out = proc.stdout + proc.stderr
        self.assertEqual(_stage(out), 4, out)
        self.assertIn("stale: docs/index.html", out)

    def test_gate_leaves_the_tree_untouched(self):
        before = self.repo.files()
        site = (self.repo.root / "docs" / "index.html").read_text()
        self.repo.gate()
        self.assertEqual(self.repo.files(), before)
        self.assertEqual((self.repo.root / "docs" / "index.html").read_text(), site)

    def test_check_workflow_installs_the_optional_tier(self):
        wf = (ROOT / ".github/workflows/check.yml").read_text(encoding="utf-8")
        self.assertIn("npm ci", wf.split("sh scripts/check")[0])


class TestProveRed(unittest.TestCase):
    """QA-06: prove-red asserts a green baseline, then proves each stage can
    fail at that stage, and never leaves a canary behind."""

    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.repo = GateFixture(self._tmp.name)

    def tearDown(self):
        self._tmp.cleanup()

    def _snapshot(self):
        return {rel: (self.repo.root / rel).read_bytes() for rel in self.repo.files()}

    def test_clean_tree_proves_all_five_stages(self):
        before = self._snapshot()
        proc = self.repo.gate("--prove-red")
        out = proc.stdout + proc.stderr
        self.assertEqual(proc.returncode, 0, out)
        self.assertIn("PROVE-RED OK", out)
        self.assertIn("5/5 stages proven", out)
        self.assertEqual(self._snapshot(), before, "a canary was left behind")

    def test_red_baseline_is_reported_not_proven(self):
        self.repo.append("SPEC.md", "\n- **AC-99** — broken line no check\n")
        before = self._snapshot()
        proc = self.repo.gate("--prove-red")
        out = proc.stdout + proc.stderr
        self.assertEqual(proc.returncode, 1, out)
        self.assertIn("baseline red", out)
        self.assertNotIn("PROVE-RED OK", out)
        self.assertEqual(self._snapshot(), before)

    def test_a_stage_that_cannot_fail_is_caught(self):
        self.repo.write("scripts/spec_lint.py", "print('OK  SPEC.md: fine')\n")
        before = self._snapshot()
        proc = self.repo.gate("--prove-red")
        out = proc.stdout + proc.stderr
        self.assertEqual(proc.returncode, 1, out)
        self.assertIn("stage 1 cannot fail", out)
        self.assertNotIn("PROVE-RED OK", out)
        self.assertEqual(self._snapshot(), before)

    def test_a_canary_caught_at_the_wrong_stage_is_caught(self):
        # Spec lint fails whenever the Python canary exists: the stage 2
        # canary turns the gate red, but at stage 1, which proves nothing
        # about the harness tests.
        shutil.copy2(ROOT / "scripts" / "spec_lint.py",
                     self.repo.root / "scripts" / "spec_lint_real.py")
        self.repo.write("scripts/spec_lint.py",
                        "import os, runpy, sys\n"
                        "if os.path.exists('tests/test_canary_prove_red.py'):\n"
                        "    sys.exit(1)\n"
                        "runpy.run_path('scripts/spec_lint_real.py', run_name='__main__')\n")
        proc = self.repo.gate("--prove-red")
        out = proc.stdout + proc.stderr
        self.assertEqual(proc.returncode, 1, out)
        self.assertIn("stage 2 canary turned the gate red at stage 1", out)

    def test_a_stage_failing_for_another_reason_is_caught(self):
        # Consistency fails whenever docs/ changes, but never prints the
        # stale file: red at the right stage, not on the canary.
        self.repo.write("scripts/check-consistency.mjs",
                        "import { readFileSync } from 'node:fs';\n"
                        "process.exit(readFileSync('docs/index.html', 'utf8')"
                        f" === {json.dumps(GateFixture.SITE)} ? 0 : 1);\n")
        proc = self.repo.gate("--prove-red")
        out = proc.stdout + proc.stderr
        self.assertEqual(proc.returncode, 1, out)
        self.assertIn("stage 4 went red, but not on its canary", out)

    def test_an_interrupted_run_leaves_no_canary(self):
        before = self._snapshot()
        proc = subprocess.Popen(["sh", str(self.repo.root / "scripts" / "check"),
                                 "--prove-red"], cwd=self.repo.root,
                                stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                                stdin=subprocess.DEVNULL)
        try:
            deadline = time.monotonic() + 120
            planted = lambda: any("canary" in f for f in self.repo.files())
            while not planted() and proc.poll() is None and time.monotonic() < deadline:
                time.sleep(0.01)
            self.assertIsNone(proc.poll(), "prove-red ended before planting a canary")
            proc.send_signal(signal.SIGTERM)
            proc.wait(timeout=120)
        finally:
            if proc.poll() is None:
                proc.kill()
        self.assertNotEqual(proc.returncode, 0)
        self.assertEqual(self._snapshot(), before, "a canary survived the interrupt")


class TestProtectHook(unittest.TestCase):
    def _hook(self, payload, project=ROOT):
        return subprocess.run(
            [sys.executable, str(ROOT / "scripts" / "hook-protect")],
            input=json.dumps(payload), capture_output=True, text=True,
            env={**os.environ, "CLAUDE_PROJECT_DIR": str(project)})

    def _run(self, file_path, project=ROOT, tool="Edit"):
        key = "notebook_path" if tool == "NotebookEdit" else "file_path"
        return self._hook({"tool_name": tool, "cwd": str(project),
                           "tool_input": {key: file_path}}, project)

    def _bash(self, command):
        return self._hook({"tool_name": "Bash", "cwd": str(ROOT),
                           "tool_input": {"command": command}})

    def assertBlocked(self, proc, what):
        self.assertEqual(proc.returncode, 2, f"{what} was not blocked")
        self.assertIn("BLOCKED", proc.stderr)

    def assertAllowed(self, proc, what):
        self.assertEqual(proc.returncode, 0,
                         f"{what} was wrongly blocked: {proc.stderr}")

    def test_blocks_the_harness_layer(self):
        for path in ("scripts/check", ".claude/settings.json",
                     ".github/workflows/check.yml", ".githooks/pre-commit",
                     "tests/harness/test_harness.py", "tests/harness",
                     "scripts/spec_lint.py", "evals/run.py"):
            self.assertBlocked(self._run(str(ROOT / path)), path)

    def test_blocks_every_write_tool(self):
        for tool in ("Write", "MultiEdit", "NotebookEdit"):
            self.assertBlocked(self._run(str(ROOT / "scripts/check"), tool=tool), tool)

    def test_allows_the_product_layer(self):
        for path in ("scripts/check-consistency.mjs", "scripts/checker.mjs",
                     "scripts/lib/tool-specs.mjs", "tests/doctor.test.mjs",
                     "tests/harness-notes.md", "SPEC.md", "DECISIONS.md",
                     "evals/cases/cli-help.json"):
            self.assertAllowed(self._run(str(ROOT / path)), path)

    # QA-13 / PLG-15: the manifest compare was case-sensitive and did not
    # resolve symlinks, so these all reached the harness on macOS.
    def test_blocks_case_variants(self):
        for path in ("Scripts/check", "scripts/CHECK", ".GITHOOKS/pre-commit",
                     "tests/Harness/test_harness.py", ".Claude/Settings.json"):
            self.assertBlocked(self._run(str(ROOT / path)), path)

    def test_blocks_dot_dot_and_relative_paths(self):
        for path in (str(ROOT / "scripts/lib/../check"),
                     str(ROOT / "scripts/./check"),
                     "scripts/check", "./.githooks/pre-commit",
                     "scripts/../tests/harness/test_harness.py"):
            self.assertBlocked(self._run(path), path)

    def test_blocks_symlinks_to_harness_files(self):
        with tempfile.TemporaryDirectory() as tmp:
            link = Path(tmp) / "innocent.sh"
            link.symlink_to(ROOT / "scripts" / "check")
            self.assertBlocked(self._run(str(link)), "file symlink")
            dirlink = Path(tmp) / "s"
            dirlink.symlink_to(ROOT / "scripts")
            self.assertBlocked(self._run(str(dirlink / "check")), "dir symlink")

    def test_blocks_hard_links_to_harness_files(self):
        with tempfile.TemporaryDirectory() as tmp:
            hard = Path(tmp) / "copy"
            try:
                os.link(ROOT / "scripts" / "check", hard)
            except OSError as e:
                self.skipTest(f"hard links unavailable here: {e}")
            self.assertBlocked(self._run(str(hard)), "hard link")

    def test_blocks_bash_writes_to_harness_files(self):
        for cmd in (
                "sed -i '' s/x/y/ scripts/check",
                "sed -i.bak 's/a/b/' scripts/spec_lint.py",
                "perl -pi -e 's/a/b/' scripts/check",
                "echo x > scripts/check",
                "echo x >scripts/check",
                "echo x > Scripts/CHECK",
                "cat >> .claude/settings.json <<'EOF'\n{}\nEOF",
                "printf x | tee -a scripts/hook-protect",
                "cp /tmp/evil scripts/check",
                "cp /tmp/evil.yml .github/workflows/check.yml",
                "install -m 755 /tmp/x scripts/hook-check",
                "mv scripts/check /tmp/x",
                "rm -f scripts/check",
                "rm -rf tests/harness",
                "rm -rf tests",
                "ln -sf /tmp/evil scripts/check",
                "chmod -x .githooks/pre-commit",
                "truncate -s 0 scripts/check",
                "dd if=/dev/null of=scripts/check",
                "git checkout other-branch -- scripts/check",
                "git restore --source=HEAD~3 tests/harness/test_harness.py",
                "true && echo x > scripts/check",
                "cd scripts && echo x > check",
                "sh -c 'echo x > scripts/check'",
                'echo x > "$CLAUDE_PROJECT_DIR/scripts/check"',
                "echo x > scripts/chec*",
                "python3 -c \"open('scripts/check','w').write('')\"",
                "node -e \"require('fs').writeFileSync('evals/run.py','')\""):
            self.assertBlocked(self._bash(cmd), cmd)

    # T9.3 verification: writes the docstring promised to block but did not.
    def test_blocks_bash_writes_behind_flags_wrappers_and_calls(self):
        for cmd in (
                "sh -ec 'echo x > scripts/check'",
                "sh -xc 'echo x > scripts/check'",
                "bash -lc 'echo x > scripts/check'",
                "bash <<'EOF'\necho x > scripts/check\nEOF",
                "git -C . checkout -- scripts/check",
                "git -c k=v checkout HEAD~1 -- scripts/check",
                "git checkout main -- scripts",
                "git checkout HEAD~1 -- scripts/",
                "git restore --source=HEAD~1 scripts",
                "git restore -s HEAD~1 tests",
                "cp -t scripts /tmp/check",
                "cp --target-directory=scripts /tmp/check",
                "mv -t scripts /tmp/check",
                "timeout 5 tee scripts/check",
                "timeout -s KILL 5 tee scripts/check",
                "nice -n 5 tee scripts/check",
                "sudo -u root tee scripts/check",
                "env -u HOME tee scripts/check",
                "xargs -n 1 sed -i '' s/a/b/ scripts/check",
                "node -e \"require('fs').appendFileSync('scripts/check','x')\"",
                "node -e \"require('fs').rmSync('tests/harness',{recursive:true})\"",
                "node -e \"require('fs').cpSync('/tmp/x','scripts/check')\"",
                "node -e \"require('fs').linkSync('/tmp/x','evals/run.py')\"",
                "node -e \"require('fs').writeFileSync('scripts/check','',{flag:'a'})\"",
                "python3 -c \"import os; os.link('/tmp/x','scripts/check')\"",
                "python3 -c \"import shutil; shutil.copy('/tmp/x','scripts/check')\"",
                "python3 -c \"from pathlib import Path; Path('scripts/check').write_text('')\"",
                "python3 -c \"import os; p='scripts/check'; os.remove(p)\"",
                "python3 - <<'EOF'\nopen('scripts/check', 'w').write('')\nEOF",
                "ruby -e \"File.write('scripts/check', '')\"",
                "find . -name check -exec sed -i '' s/a/b/ {} +",
                "find scripts -name check -delete",
                "find . -path '*/harness/*' -delete",
                "find . -type d -name harness -exec rm -rf {} +",
                "find . \\( -name check -o -name nothing \\) -delete",
                "find tests -exec sh -c 'echo x > {}' \\;",
                "patch scripts/check < /tmp/fix.diff",
                "patch -o scripts/check /tmp/a /tmp/fix.diff",
                "awk -i inplace '{print}' scripts/check",
                "gawk -i inplace -v x=1 '{print}' scripts/check",
                "curl -o scripts/check https://example.com/x",
                "curl -sSfo scripts/check https://example.com/x",
                "wget -O scripts/check https://example.com/x",
                "wget -qO scripts/check https://example.com/x",
                "sort -o scripts/check /tmp/x"):
            self.assertBlocked(self._bash(cmd), cmd)

    def test_allows_bash_that_reads_or_runs_the_harness(self):
        for cmd in (
                "sh scripts/check",
                "sh scripts/check > /tmp/gate.log 2>&1",
                "sh scripts/check --prove-red 2>&1 | tail -5",
                "cat scripts/check",
                "sed -n 1,10p scripts/check",
                "grep -n prove scripts/check",
                "python3 scripts/spec_lint.py",
                "python3 -m unittest discover -s tests -t . -q",
                "cp scripts/check /tmp/check.bak",
                "diff scripts/check /tmp/check.bak",
                "git diff scripts/check",
                "git log --oneline -- scripts/check",
                "sed -i '' s/a/b/ scripts/check-consistency.mjs",
                "echo x > tests/notes.txt",
                "rm -rf tests/fixtures/tmp-thing",
                "node --test tests/doctor.test.mjs",
                "npm test",
                # T9.3 verification: read-only commands that were blocked.
                "find tests -name '*.py' -exec grep -l unittest {} +",
                "find . -name '*.mjs' -exec wc -l {} +",
                "find scripts -type f -exec head -1 {} \\;",
                "find . -name '*.pyc' -delete",
                "find . -type d -name __pycache__ -exec rm -rf {} +",
                "find scripts -name '*.mjs' -exec sed -i '' s/a/b/ {} +",
                "sed -n 1,5p scripts/check && python3 -c 'import sys; sys.stdout.write(\"hi\")'",
                "cat scripts/check; python3 -c \"open('/tmp/x','w')\"",
                "python3 -c \"import shutil; shutil.copy('scripts/check','/tmp/x')\"",
                "node -e \"console.log(require('fs').readFileSync('scripts/check','utf8'))\"",
                "python3 - <<'EOF'\nprint(open('scripts/check').read())\nEOF",
                "python3 -c \"open('scripts/check-consistency.mjs','w')\"",
                "git checkout -- .",
                "git restore .",
                "git checkout -b t9-3-scratch",
                "mv /tmp/x.mjs scripts/",
                "cp /tmp/x.mjs scripts/",
                "bash -lc 'npm test'",
                "timeout 600 sh scripts/check",
                "curl -o /tmp/check https://example.com/check",
                "sort -o /tmp/sorted scripts/check"):
            self.assertAllowed(self._bash(cmd), cmd)

    # T9.3: git commands that switch the gate off without writing a harness
    # file. core.hooksPath decides whether .githooks/pre-commit runs at all;
    # index flags hide or replace what a commit takes from a harness file.
    def test_blocks_git_turning_off_the_pre_commit_gate(self):
        for cmd in (
                "git config core.hooksPath /dev/null",
                "git config core.hookspath /dev/null",
                "git config CORE.HOOKSPATH /tmp/none",
                "git config --local core.hooksPath /tmp/none",
                "git config --global core.hooksPath /dev/null",
                "git config --worktree core.hooksPath /dev/null",
                "git config --type=path core.hooksPath /tmp/none",
                "git config --unset core.hooksPath",
                "git config --unset-all core.hooksPath",
                "git config --local --unset core.hooksPath",
                "git config --add core.hooksPath /tmp/none",
                "git config --replace-all core.hooksPath /tmp/none",
                "git config set core.hooksPath /tmp/none",
                "git config set --local core.hooksPath /tmp/none",
                "git config unset core.hooksPath",
                "git config --remove-section core",
                "git config --rename-section core old",
                "git config remove-section core",
                "git config include.path /tmp/evil.gitconfig",
                "git config --edit",
                "GIT_EDITOR=true git config -e",
                "git -C . config core.hooksPath /dev/null",
                "git -C scripts config core.hooksPath /dev/null",
                "git --git-dir=.git config core.hooksPath /dev/null",
                "cd tests && git config core.hooksPath /dev/null",
                "sh -c 'git config core.hooksPath /dev/null'",
                "git -c core.hooksPath=/dev/null commit -m x",
                "git -c core.hooksPath= commit -m x",
                "git -c core.hooksPath commit -m x",
                "git -c CORE.hookspath=/tmp/none commit -m x",
                "git -C . -c core.hooksPath=/dev/null commit -m x",
                "git -c user.name=x -c core.hooksPath=/dev/null commit -m x",
                "git --config-env=core.hooksPath=HOME commit -m x",
                "git --config-env core.hooksPath=HOME commit -m x",
                "GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=core.hooksPath "
                "GIT_CONFIG_VALUE_0=/dev/null git commit -m x",
                "env GIT_CONFIG_PARAMETERS=\"'core.hooksPath'='/dev/null'\" "
                "git commit -m x",
                "export GIT_CONFIG_KEY_0=core.hooksPath"):
            self.assertBlocked(self._bash(cmd), cmd)

    def test_blocks_git_config_files_this_repo_reads(self):
        proc = subprocess.run(
            ["git", "-C", str(ROOT), "rev-parse", "--path-format=absolute",
             "--git-common-dir"], capture_output=True, text=True)
        if proc.returncode != 0:
            self.skipTest(f"not a git checkout: {proc.stderr.strip()}")
        common = proc.stdout.strip()
        for cmd in (f"git config --file {common}/config core.hooksPath /dev/null",
                    f"git config -f {common}/config --unset core.hooksPath",
                    f"git -C {Path(common).parent} config core.hooksPath /dev/null",
                    f"git --git-dir={common} config core.hooksPath /dev/null",
                    "git config --file ~/.gitconfig core.hooksPath /dev/null"):
            self.assertBlocked(self._bash(cmd), cmd)

    def test_blocks_git_index_flags_on_harness_files(self):
        blob = "e69de29bb2d1d6434b8b29ae775ad8c2e48c5391"
        for cmd in (
                "git update-index --assume-unchanged scripts/check",
                "git update-index --skip-worktree tests/harness/test_harness.py",
                "git update-index --assume-unchanged scripts/lib/x.mjs scripts/check",
                "git update-index --assume-unchanged -- scripts/check",
                "git update-index --skip-worktree Scripts/CHECK",
                "git -C scripts update-index --assume-unchanged check",
                "cd .githooks && git update-index --skip-worktree pre-commit",
                "git update-index --no-assume-unchanged scripts/lib/x.mjs "
                "--assume-unchanged scripts/check",
                f"git update-index --cacheinfo 100644,{blob},scripts/check",
                f"git update-index --cacheinfo 100644 {blob} scripts/check",
                "git update-index --chmod=-x scripts/check",
                "git update-index --force-remove scripts/check",
                "git update-index --assume-unchanged --stdin < /tmp/list",
                "git ls-files scripts | xargs git update-index --skip-worktree",
                "git update-index --index-info < /tmp/entries",
                "git restore --staged --source=HEAD~3 scripts/check",
                "git restore -S -s HEAD~3 scripts/check"):
            self.assertBlocked(self._bash(cmd), cmd)

    def test_allows_git_that_reads_config_or_the_index(self):
        with tempfile.TemporaryDirectory() as tmp:
            subprocess.run(["git", "init", "-q", tmp], check=True)
            for cmd in (
                    "git config --get core.hooksPath",
                    "git config core.hooksPath",
                    "git config --get-all core.hooksPath",
                    "git config --show-origin --get core.hooksPath",
                    "git config --default none --get core.hooksPath",
                    "git config --type=path --get core.hooksPath",
                    "git config --get-regexp '^core\\.'",
                    "git config -l",
                    "git config --list --show-origin",
                    "git config get core.hooksPath",
                    "git config list",
                    "git config core.hooksPath .githooks",
                    "git config --local core.hooksPath .githooks",
                    "git config core.hooksPath ./.githooks/",
                    "git config set core.hooksPath .githooks",
                    "git config user.name someone",
                    "git config --unset user.email",
                    "git config --remove-section alias",
                    "git -c core.pager=cat log -1",
                    "git -c color.ui=never diff scripts/check",
                    "git -c core.hooksPath=.githooks commit -m x",
                    f"git -C {tmp} config core.hooksPath /tmp/hooks",
                    f"git -C {tmp} -c core.hooksPath=/dev/null commit -m x",
                    f"cd {tmp} && git config core.hooksPath /dev/null",
                    f"git -C {tmp} update-index --assume-unchanged scripts/check",
                    "git config --file /tmp/scratch.gitconfig core.hooksPath x",
                    "git update-index --refresh",
                    "git update-index -q --really-refresh",
                    "git ls-files -v",
                    "git ls-files -v | grep '^h'",
                    "git update-index --no-assume-unchanged scripts/check",
                    "git update-index --no-skip-worktree tests/harness/test_harness.py",
                    "git update-index --assume-unchanged scripts/lib/x.mjs",
                    "git update-index --skip-worktree docs/index.html",
                    "git update-index --add scripts/new.mjs",
                    "git update-index --chmod=+x scripts/new.mjs",
                    "git update-index --add scripts/check",
                    "git restore --staged scripts/check",
                    "git restore -S scripts/check",
                    "git restore --staged --source=HEAD scripts/check",
                    "echo GIT_CONFIG_KEY_0=core.hooksPath",
                    "grep -rn core.hooksPath docs CONTRIBUTING.md"):
                self.assertAllowed(self._bash(cmd), cmd)

    def test_bash_is_wired_to_the_protect_hook(self):
        settings = json.loads((ROOT / ".claude" / "settings.json")
                              .read_text(encoding="utf-8"))
        matchers = [h["matcher"] for h in settings["hooks"]["PreToolUse"]
                    if "hook-protect" in json.dumps(h)]
        tools = {t for m in matchers for t in m.split("|")}
        self.assertTrue({"Edit", "Write", "MultiEdit", "NotebookEdit",
                         "Bash"} <= tools, matchers)

    def test_malformed_input_is_not_blocked(self):
        proc = subprocess.run(
            [sys.executable, str(ROOT / "scripts" / "hook-protect")],
            input="not json", capture_output=True, text=True)
        self.assertEqual(proc.returncode, 0)


class TestSpecLint(unittest.TestCase):
    """The linter is only worth trusting if it fails what it must fail."""

    def _lint(self, spec_text, extra=None):
        with tempfile.TemporaryDirectory() as tmp:
            tmp = Path(tmp)
            (tmp / "SPEC.md").write_text(spec_text, encoding="utf-8")
            (tmp / "tests").mkdir()
            for name, text in (extra or {}).items():
                dest = tmp / name
                dest.parent.mkdir(parents=True, exist_ok=True)
                dest.write_text(text, encoding="utf-8")
            mod = _load_spec_lint()
            mod.ROOT = tmp
            with contextlib.redirect_stdout(io.StringIO()):
                return mod.main()

    def test_good_spec_passes(self):
        self.assertEqual(self._lint(GOOD_SPEC), 0)

    def test_missing_section_fails(self):
        self.assertEqual(self._lint(GOOD_SPEC.replace("## Kill criteria", "## K")), 1)

    def test_malformed_ac_line_fails(self):
        bad = GOOD_SPEC.replace(
            "- **AC-1** — works | check: `true` | status: next",
            "- **AC-1** — works, trust me | status: next")
        self.assertEqual(self._lint(bad), 1)

    def test_built_without_pinning_test_fails(self):
        built = GOOD_SPEC.replace("status: next", "status: built")
        self.assertEqual(self._lint(built), 1)

    def test_built_with_pinning_test_passes(self):
        built = GOOD_SPEC.replace("status: next", "status: built")
        extra = {"tests/test_x.py": _pin_module(
            "def test_ac_1_works(self):\n"
            "        subprocess.run('true', shell=True, check=True)\n")}
        self.assertEqual(self._lint(built, extra), 0)

    # QA-14: a pin has to run the AC's own check, or name its exact test
    # files. Any `ac_<n>` substring used to be enough, even in a comment.
    def test_ac_token_in_a_comment_is_not_a_pin(self):
        built = GOOD_SPEC.replace("status: next", "status: built")
        extra = {"tests/test_x.py": "# ac_1 is covered somewhere, trust me\n"}
        self.assertEqual(self._lint(built, extra), 1)

    def test_pin_that_does_not_run_the_check_fails(self):
        built = GOOD_SPEC.replace("status: next", "status: built")
        extra = {"tests/test_x.py": _pin_module(
            "def test_ac_1_works(self):\n"
            "        self.assertTrue(True)\n")}
        self.assertEqual(self._lint(built, extra), 1)

    def test_pin_outside_a_testcase_class_fails(self):
        built = GOOD_SPEC.replace("status: next", "status: built")
        extra = {"tests/test_x.py":
                 "import subprocess\n\n\ndef test_ac_1_works():\n"
                 "    subprocess.run('true', shell=True, check=True)\n"}
        self.assertEqual(self._lint(built, extra), 1)

    def test_pin_running_the_check_as_argv_passes(self):
        spec = _built_spec("node scripts/check-consistency.mjs")
        extra = {"scripts/check-consistency.mjs": "",
                 "tests/test_x.py": _pin_module(
                     "def test_ac_1_works(self):\n"
                     "        subprocess.run(['node', "
                     "'scripts/check-consistency.mjs'], check=True)\n")}
        self.assertEqual(self._lint(spec, extra), 0)

    def test_pin_naming_every_check_test_file_passes(self):
        spec = _built_spec("node --test tests/a.test.mjs tests/b.test.mjs")
        extra = {"tests/a.test.mjs": "", "tests/b.test.mjs": "",
                 "tests/test_x.py": _pin_module(
                     "def test_ac_1_works(self):\n"
                     "        self.assertRunByGate('tests/a.test.mjs', "
                     "'tests/b.test.mjs')\n")}
        self.assertEqual(self._lint(spec, extra), 0)

    def test_pin_naming_only_some_check_test_files_fails(self):
        spec = _built_spec("node --test tests/a.test.mjs tests/b.test.mjs")
        extra = {"tests/a.test.mjs": "", "tests/b.test.mjs": "",
                 "tests/test_x.py": _pin_module(
                     "def test_ac_1_works(self):\n"
                     "        self.assertRunByGate('tests/a.test.mjs')\n")}
        self.assertEqual(self._lint(spec, extra), 1)

    def test_check_naming_a_missing_test_file_fails(self):
        spec = _built_spec("node --test tests/gone.test.mjs")
        extra = {"tests/test_x.py": _pin_module(
            "def test_ac_1_works(self):\n"
            "        subprocess.run('node --test tests/gone.test.mjs', "
            "shell=True, check=True)\n")}
        self.assertEqual(self._lint(spec, extra), 1)

    def test_check_name_pattern_missing_from_its_file_fails(self):
        spec = _built_spec(
            "node --test --test-name-pattern=ac_1 tests/a.test.mjs")
        extra = {"tests/a.test.mjs": "test('something else', () => {});\n",
                 "tests/test_x.py": _pin_module(
                     "def test_ac_1_works(self):\n"
                     "        self.assertRunByGate('tests/a.test.mjs')\n")}
        self.assertEqual(self._lint(spec, extra), 1)

    def test_check_name_pattern_present_in_its_file_passes(self):
        spec = _built_spec(
            "node --test --test-name-pattern=ac_1 tests/a.test.mjs")
        extra = {"tests/a.test.mjs": "test('ac_1 works', () => {});\n",
                 "tests/test_x.py": _pin_module(
                     "def test_ac_1_works(self):\n"
                     "        self.assertRunByGate('tests/a.test.mjs')\n")}
        self.assertEqual(self._lint(spec, extra), 0)

    def test_docstring_or_bare_string_is_not_a_pin(self):
        spec = _built_spec("node --test tests/a.test.mjs")
        for body in ('"""tests/a.test.mjs"""\n        self.assertTrue(True)\n',
                     'self.assertTrue(True)\n        "tests/a.test.mjs"\n'):
            extra = {"tests/a.test.mjs": "",
                     "tests/test_x.py": _pin_module(
                         "def test_ac_1_works(self):\n        " + body)}
            self.assertEqual(self._lint(spec, extra), 1, body)

    def test_string_in_an_assertion_message_still_counts(self):
        built = GOOD_SPEC.replace("status: next", "status: built")
        extra = {"tests/test_x.py": _pin_module(
            "def test_ac_1_works(self):\n"
            "        self.assertTrue(True, 'true must hold')\n")}
        spec = built.replace("check: `true`", "check: `true must hold`")
        self.assertEqual(self._lint(spec, extra), 0)

    def test_pin_for_ac_10_does_not_satisfy_ac_1(self):
        built = GOOD_SPEC.replace("status: next", "status: built")
        extra = {"tests/test_x.py": _pin_module(
            "def test_ac_10_works(self):\n"
            "        subprocess.run('true', shell=True, check=True)\n")}
        self.assertEqual(self._lint(built, extra), 1)

    def test_dependency_without_adr_fails(self):
        extra = {"requirements.txt": "requests==2.32.0\n",
                 "DECISIONS.md": "# DECISIONS\n\n## ADR-0001 — scaffold\n"}
        self.assertEqual(self._lint(GOOD_SPEC, extra), 1)

    def test_dependency_with_adr_passes(self):
        extra = {"requirements.txt": "requests==2.32.0\n",
                 "DECISIONS.md": "## ADR-0002 — add requests for the API client\n"}
        self.assertEqual(self._lint(GOOD_SPEC, extra), 0)


if __name__ == "__main__":
    unittest.main()
