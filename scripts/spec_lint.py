#!/usr/bin/env python3
"""Deterministic spec linter — the contract SPEC.md must honor.

Enforced, each as an exit-1 failure with the exact expected grammar:
  1. SPEC.md exists at the repo root and carries every required section.
  2. Every acceptance-criterion line parses:
       - **AC-n** — <criterion> | check: `<command>` | status: next|built|dropped
     AC ids are unique; at least one AC is not dropped.
  3. Every `status: built` AC has a pinning test, and the pin is tied to
     the AC's own `check:` (QA-14, ADR-0002):
       - the pin is a method named `test_ac_<n>` or `test_ac_<n>_*` on a
         `*TestCase` class in a `tests/**/test*.py` file (a comment or a
         string mentioning ac_<n> is not a pin);
       - the pin's string literals (not docstrings or bare string
         statements) hold the check command verbatim, or its
         argv as one list/tuple literal, or every `tests/...` file the
         check names (the gate's product-test stage runs those files);
       - every repo file the check names exists, and a
         `--test-name-pattern=<p>` in the check appears in a file it names.
     Claiming built without a pin is a lint failure, not a style issue.
     What this cannot prove: that the pin's code runs what its literals
     name. It reads source; it does not execute the check.
  4. If requirements.txt lists a package, DECISIONS.md must name it in an
     ADR — dependencies without a recorded decision fail the gate.

stdlib only. Run: python3 scripts/spec_lint.py
"""
import ast
import re
import shlex
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
SECTIONS = ["## Job", "## Non-goals", "## Acceptance criteria",
            "## Interfaces", "## Evals", "## Dependencies", "## Kill criteria"]
AC_GRAMMAR = ("- **AC-n** — <criterion> | check: `<command>` "
              "| status: next|built|dropped")
AC_RE = re.compile(r"^- \*\*AC-(\d+)\*\* — (.+?) \| check: `([^`]+)` "
                   r"\| status: (next|built|dropped)\s*$")
# Repo files a check command names (globs such as bin/*.mjs are skipped).
CHECK_FILE_RE = re.compile(
    r"(?<![\w./-])((?:tests|scripts|evals|bin|site)/[\w./-]+"
    r"\.(?:mjs|cjs|js|py|json|sh))(?![\w*])")
TEST_FILE_RE = re.compile(r"^tests/.+\.(?:mjs|cjs|js|py)$")
NAME_PATTERN_RE = re.compile(r"--test-name-pattern[= ]([^\s'\"]+)")
PIN_NAME_RE = re.compile(r"^test_ac_(\d+)(?:_|$)")


def collect_pins(tests_dir: Path) -> dict:
    """{ac number: [(file, string literals, list/tuple literals)]} for every
    `test_ac_<n>` method on a *TestCase class in tests/**/test*.py."""
    pins = {}
    if not tests_dir.exists():
        return pins
    for path in sorted(tests_dir.rglob("test*.py")):
        if not path.is_file():
            continue
        try:
            tree = ast.parse(path.read_text(encoding="utf-8"))
        except SyntaxError:
            continue  # the harness-tests stage reports it
        for cls in ast.walk(tree):
            if not isinstance(cls, ast.ClassDef):
                continue
            bases = [getattr(b, "attr", getattr(b, "id", "")) for b in cls.bases]
            if not any(b.endswith("TestCase") for b in bases):
                continue
            for fn in cls.body:
                if not isinstance(fn, (ast.FunctionDef, ast.AsyncFunctionDef)):
                    continue
                m = PIN_NAME_RE.match(fn.name)
                if not m:
                    continue
                strings, seqs = [], []
                # A docstring or a bare string statement runs nothing.
                inert = {id(n.value) for n in ast.walk(fn)
                         if isinstance(n, ast.Expr) and isinstance(n.value, ast.Constant)}
                for node in ast.walk(fn):
                    if id(node) in inert:
                        continue
                    if isinstance(node, ast.Constant) and isinstance(node.value, str):
                        strings.append(node.value)
                    elif isinstance(node, (ast.List, ast.Tuple)) and node.elts and all(
                            isinstance(e, ast.Constant) and isinstance(e.value, str)
                            for e in node.elts):
                        seqs.append([e.value for e in node.elts])
                pins.setdefault(m.group(1), []).append((path, strings, seqs))
    return pins


def pin_runs_check(check: str, strings: list, seqs: list) -> bool:
    if any(check in s for s in strings):
        return True
    try:
        argv = shlex.split(check)
    except ValueError:
        argv = None
    if argv and argv in seqs:
        return True
    files = [f for f in CHECK_FILE_RE.findall(check) if TEST_FILE_RE.match(f)]
    return bool(files) and all(any(f in s for s in strings) for f in files)


def check_ac_wiring(root: Path, n: str, check: str, pins: dict) -> list:
    """Errors for one built AC: missing files its check names, a name
    pattern absent from those files, and a missing or unrelated pin."""
    errors = []
    named = CHECK_FILE_RE.findall(check)
    missing = [f for f in named if not (root / f).is_file()]
    for f in missing:
        errors.append(f"AC-{n}'s check names {f}, which does not exist — fix "
                      f"the check or restore the file")
    for pattern in NAME_PATTERN_RE.findall(check):
        texts = [(root / f).read_text(encoding="utf-8")
                 for f in named if f not in missing]
        if texts and not any(pattern in t for t in texts):
            errors.append(f"AC-{n}'s check filters on --test-name-pattern="
                          f"{pattern}, but no file it names contains "
                          f"'{pattern}' — the check would run zero tests")
    candidates = pins.get(n, [])
    if not candidates:
        errors.append(f"AC-{n} claims status: built but no test_ac_{n} method "
                      f"on a TestCase under tests/ pins it — write the pinning "
                      f"test or set status back to next")
    elif not any(pin_runs_check(check, s, q) for _p, s, q in candidates):
        where = ", ".join(sorted({p.relative_to(root).as_posix()
                                  for p, _s, _q in candidates}))
        errors.append(f"AC-{n}'s pin ({where}) neither runs its check "
                      f"`{check}` nor names every test file it lists — pin "
                      f"the AC's own check")
    return errors


def main() -> int:
    errors = []
    spec_path = ROOT / "SPEC.md"
    if not spec_path.exists():
        print("FAIL  SPEC.md missing at repo root — run brief 142 · Spec the Product")
        return 1
    spec = spec_path.read_text(encoding="utf-8")

    for section in SECTIONS:
        if section not in spec:
            errors.append(f"SPEC.md missing required section '{section}'")

    acs, seen = [], set()
    for line in spec.splitlines():
        if not line.startswith("- **AC-"):
            continue
        m = AC_RE.match(line)
        if not m:
            errors.append(f"AC line does not parse: {line!r}\n"
                          f"        expected grammar: {AC_GRAMMAR}")
            continue
        n, _criterion, _check, status = m.groups()
        if n in seen:
            errors.append(f"duplicate id AC-{n} — ids are never reused "
                          f"(retire with status: dropped instead)")
        seen.add(n)
        acs.append((n, status, _check))

    if not any(status != "dropped" for _n, status, _c in acs):
        errors.append("SPEC.md has no live acceptance criteria — at least one "
                      "AC with status next or built is required")

    pins = collect_pins(ROOT / "tests")
    for n, status, check in acs:
        if status == "built":
            errors.extend(check_ac_wiring(ROOT, n, check, pins))

    req = ROOT / "requirements.txt"
    if req.exists():
        decisions = (ROOT / "DECISIONS.md").read_text(encoding="utf-8") \
            if (ROOT / "DECISIONS.md").exists() else ""
        for raw in req.read_text(encoding="utf-8").splitlines():
            line = raw.strip()
            if not line or line.startswith("#"):
                continue
            pkg = re.split(r"[<>=!~\[; ]", line)[0]
            if pkg and pkg not in decisions:
                errors.append(f"dependency '{pkg}' in requirements.txt has no "
                              f"ADR in DECISIONS.md naming it — record the "
                              f"decision or remove the package")

    if errors:
        for e in errors:
            print(f"FAIL  {e}")
        return 1
    live = sum(1 for _n, s, _c in acs if s != "dropped")
    built = sum(1 for _n, s, _c in acs if s == "built")
    print(f"OK  SPEC.md: {live} live AC(s), {built} built and test-pinned")
    return 0


if __name__ == "__main__":
    sys.exit(main())
