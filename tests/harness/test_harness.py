"""Tests of the harness itself: files present, hooks wired, the protect
hook blocking what it must, and the spec linter honest about bad specs.
This directory is part of the harness layer — operator-owned."""
import contextlib
import importlib.util
import io
import json
import os
import subprocess
import sys
import tempfile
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
                "npm test"):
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
