"""Pinning tests for SPEC.md's built acceptance criteria (product layer).

`scripts/spec_lint.py` requires every `status: built` AC to have a
`test_ac_<n>` method here that runs the AC's own `check:` command, or names
every test file that check lists (QA-14). Each pin is CHEAP (never the full
suite, never the full gate):
  - an AC checked by `node --test <files>` is pinned by `assertRunByGate`:
    the files exist and sit inside the suite glob the gate's product-test
    stage runs, so the gate runs them once there instead of twice;
  - an AC checked by a whole gate stage (npm test, consistency, evals) is
    pinned by asserting the gate runs that exact command, so a canary for
    that stage fails at that stage (`--prove-red`, QA-06);
  - any other cheap check runs verbatim here.
"""
import fnmatch
import json
import subprocess
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
PKG = json.loads((ROOT / "package.json").read_text(encoding="utf-8"))
GATE = (ROOT / "scripts" / "check").read_text(encoding="utf-8")
SUITE_GLOB = "tests/**/*.test.mjs"


def _run(cmd, timeout=60):
    return subprocess.run(cmd, cwd=ROOT, capture_output=True, text=True,
                          stdin=subprocess.DEVNULL, timeout=timeout)


def _sh(cmd, timeout=60):
    return subprocess.run(cmd, cwd=ROOT, shell=True, capture_output=True,
                          text=True, stdin=subprocess.DEVNULL, timeout=timeout)


class TestAcPins(unittest.TestCase):
    def assertRunByGate(self, *files, name_pattern=None):
        """Each file exists and the gate's product-test stage runs it."""
        self.assertIn(f'"{SUITE_GLOB}"', GATE,
                      f"the gate's product stage must run the whole {SUITE_GLOB} suite")
        for f in files:
            self.assertTrue((ROOT / f).is_file(), f"{f} is missing")
            self.assertTrue(fnmatch.fnmatch(f, "tests/*.test.mjs"),
                            f"{f} is outside {SUITE_GLOB}, so the gate never runs it")
            if name_pattern:
                self.assertIn(name_pattern, (ROOT / f).read_text(encoding="utf-8"))

    def test_ac_1_product_suite_is_wired_into_the_gate(self):
        # `npm test` and the gate's product stage run the same suite; the
        # gate adds the census reporter, which npm test cannot pass through.
        self.assertEqual(PKG["scripts"]["test"], f'node --test "{SUITE_GLOB}"',
                         "npm test must run the suite the gate runs")
        self.assertRegex(GATE, r'node --test [^\n]*\\\n[^\n]*\\\n\s*"tests/\*\*/\*\.test\.mjs"')

    def test_ac_2_consistency_gate_green(self):
        # The gate's consistency stage runs this check; a second run here
        # would make a consistency canary fail at the harness stage.
        self.assertIn("node scripts/check-consistency.mjs", GATE)

    def test_ac_3_zero_runtime_dependencies(self):
        proc = _sh('''node -e "const p=JSON.parse(require('fs').readFileSync('package.json','utf8'));process.exit(p.dependencies&&Object.keys(p.dependencies).length?1:0)"''')
        self.assertEqual(proc.returncode, 0, proc.stderr)
        self.assertFalse(PKG.get("dependencies"),
                         "runtime dependencies must stay empty (charter invariant)")
        self.assertIn("web-tree-sitter", PKG.get("optionalDependencies", {}),
                      "the AST tier stays optional, never required")

    def test_ac_4_prove_red_and_hooks_wired(self):
        # Not run here: prove-red runs the whole gate six times. The weekly
        # vitals workflow runs it verbatim.
        vitals = (ROOT / ".github/workflows/weekly-vitals.yml").read_text(encoding="utf-8")
        self.assertIn("sh scripts/check --prove-red", vitals)
        check = GATE
        self.assertIn("--prove-red", check)
        self.assertIn("baseline red", check)
        self.assertIn("5/5 stages proven", check)
        settings = json.loads((ROOT / ".claude" / "settings.json")
                              .read_text(encoding="utf-8"))
        self.assertIn("hook-check", json.dumps(settings["hooks"]["PostToolUse"]))
        pre_commit = (ROOT / ".githooks" / "pre-commit").read_text(encoding="utf-8")
        self.assertIn("scripts/check", pre_commit)

    def test_ac_5_tarball_excludes_harness(self):
        self.assertRunByGate("tests/package-shape.test.mjs")
        files = PKG["files"]
        for negation in ("!scripts/check", "!scripts/spec_lint.py",
                         "!scripts/hook-check", "!scripts/hook-protect"):
            self.assertIn(negation, files)

    def test_ac_6_cli_front_door_answers_help(self):
        proc = _sh("""sh -c 'for b in bin/*.mjs; do node "$b" --help >/dev/null || exit 1; done'""")
        self.assertEqual(proc.returncode, 0, proc.stderr)
        proc = _run(["node", "bin/codeweb.mjs", "--help"])
        self.assertIn("usage: codeweb", proc.stdout)

    def test_ac_7_evals_floor_holds(self):
        # The gate's eval stage runs this check; a second run here would make
        # an eval canary fail at the harness stage.
        self.assertIn("python3 evals/run.py", GATE)

    def test_ac_8_json_tier_wired(self):
        self.assertRunByGate("tests/json-support.test.mjs")
        extractor = (ROOT / "scripts" / "extract-symbols.mjs") \
            .read_text(encoding="utf-8")
        self.assertIn("jsonFiles", extractor,
                      "the extractor enumerates .json into the resolution universe")

    def test_ac_9_snapshot_diff_loop_wired(self):
        self.assertRunByGate("tests/mcp-snapshot-diff.test.mjs")
        refresh = (ROOT / "scripts" / "refresh.mjs").read_text(encoding="utf-8")
        self.assertIn("graph.prev.json", refresh,
                      "refresh --snapshot preserves the pre-refresh graph")
        server = (ROOT / "scripts" / "mcp-server.mjs").read_text(encoding="utf-8")
        self.assertIn("graph.prev.json", server,
                      "codeweb_diff defaults its before side to the snapshot")

    def test_ac_10_dependents_tool_wired(self):
        self.assertRunByGate("tests/mcp-dependents.test.mjs")
        specs = (ROOT / "scripts" / "lib" / "tool-specs.mjs") \
            .read_text(encoding="utf-8")
        self.assertIn("codeweb_dependents", specs,
                      "the union answer is declared once, in the D1 manifest")

    def test_ac_11_staleness_parity_wired(self):
        self.assertRunByGate("tests/mcp-staleness-parity.test.mjs")
        server = (ROOT / "scripts" / "mcp-server.mjs").read_text(encoding="utf-8")
        self.assertIn("staleForReply", server,
                      "spawned advisor replies carry the call-time verdict")

    def test_ac_13_shared_product_identity(self):
        self.assertRunByGate("tests/product-clarity-copy.test.mjs")
        product = json.loads((ROOT / "site/data/product.json").read_text())
        self.assertIn("See what your AI edits affect.", json.dumps(product))
        self.assertIn("Structural checks for AI code changes.", PKG["description"])

    def test_ac_14_setup_recipes_share_one_source(self):
        build = (ROOT / "site/build.mjs").read_text()
        self.assertIn("clientRecipes", build)
        self.assertRunByGate("tests/product-clarity-setup-page.test.mjs")

    def test_ac_15_installed_command_dispatch(self):
        self.assertRunByGate("tests/product-clarity-setup.test.mjs")
        for command in ("setup", "doctor", "review", "gate"):
            proc = _run(["node", "bin/codeweb.mjs", command, "--help"])
            self.assertEqual(proc.returncode, 0, proc.stderr)

    def test_ac_16_review_evidence_and_html_wired(self):
        source = (ROOT / "scripts/review.mjs").read_text()
        self.assertIn("changeReviewEvidence", source)
        self.assertIn("changeReviewHtml", source)
        self.assertRunByGate("tests/product-clarity-review.test.mjs")

    def test_ac_17_finding_decisions_wired(self):
        source = (ROOT / "scripts/build-report.mjs").read_text()
        self.assertIn("findingDecision", source)
        self.assertRunByGate("tests/product-clarity-findings.test.mjs")

    def test_ac_18_demo_has_source_and_engine_provenance(self):
        self.assertRunByGate("tests/product-clarity-demo.test.mjs", "tests/brand-sync.test.mjs")
        graph = json.loads((ROOT / "docs/demo/axios.graph.json").read_text())
        self.assertEqual(graph["meta"]["extractorVersion"], PKG["version"])
        self.assertEqual(len(graph["meta"]["sourceCommit"]), 40)
        self.assertNotIn("root", graph["meta"])

    def test_ac_19_report_only_keeps_error_exit(self):
        self.assertRunByGate("tests/product-clarity-gate.test.mjs")
        proc = _run(["node", "bin/codeweb.mjs", "gate", "--report-only", "--imaginary"])
        self.assertEqual(proc.returncode, 2, proc.stderr)

    def test_ac_20_reproducible_demo_entry(self):
        self.assertRunByGate("tests/product-clarity-evidence.test.mjs")
        proc = _run(["node", "scripts/product-demo.mjs", "--help"])
        self.assertEqual(proc.returncode, 0, proc.stderr)
        self.assertTrue((ROOT / "docs/guides/product-clarity-pilot.md").exists())

    def test_ac_12_agent_provenance_wired(self):
        self.assertRunByGate("tests/agent-graph-label.test.mjs")
        brief = (ROOT / "scripts" / "lib" / "brief-core.mjs") \
            .read_text(encoding="utf-8")
        self.assertIn("AGENT_ENGINES", brief,
                      "the briefing reads the fallback's provenance stamp")

    def test_ac_21_actionable_gate_comments(self):
        self.assertRunByGate("tests/gate-md.test.mjs", "tests/ci-gate.test.mjs")

    def test_ac_22_context_analysis(self):
        self.assertRunByGate("tests/context-analysis.test.mjs")

    def test_ac_23_edit_baseline(self):
        self.assertRunByGate("tests/edit-baseline.test.mjs")

    def test_ac_24_setup_diagnostics(self):
        self.assertRunByGate("tests/doctor.test.mjs")

    def test_ac_25_first_use_cycle(self):
        self.assertRunByGate("tests/first-run.test.mjs", "tests/first-use-cycle.test.mjs")

    def test_ac_26_shipped_hooks_metadata(self):
        self.assertRunByGate("tests/hooks-config.test.mjs", "tests/brief.test.mjs", "tests/awareness.test.mjs", "tests/post-edit-diff.test.mjs")

    def test_ac_27_incomplete_analysis_containment(self):
        self.assertRunByGate("tests/analysis-completeness.test.mjs", "tests/ci-gate.test.mjs")

    def test_ac_28_cli_file_target(self):
        self.assertRunByGate("tests/first-use-target.test.mjs", name_pattern="ac_28")

    def test_ac_29_mcp_file_target(self):
        self.assertRunByGate("tests/first-use-target.test.mjs", name_pattern="ac_29")

    def test_ac_30_evidence_reconciliation(self):
        self.assertRunByGate("tests/evidence-core.test.mjs")

    def test_ac_31_coherent_evidence_snapshot(self):
        self.assertRunByGate("tests/evidence-snapshot.test.mjs")

    def test_ac_32_immutable_evidence_store(self):
        self.assertRunByGate("tests/evidence-store.test.mjs")

    def test_ac_33_evidence_transport_parity(self):
        self.assertRunByGate("tests/evidence-transport.test.mjs")

    def test_ac_34_bounded_similarity_output(self):
        self.assertRunByGate("tests/find-similar-output.test.mjs", "tests/find-similar.test.mjs", "tests/structural-clone.test.mjs")

    def test_ac_35_native_evidence_repairs(self):
        self.assertRunByGate("tests/native-evidence-repairs.test.mjs")

    def test_ac_36_static_usage_correctness(self):
        self.assertRunByGate("tests/static-usages.test.mjs")

    def test_ac_37_inversion_source_correctness(self):
        self.assertRunByGate("tests/inversion-correctness.test.mjs")

    def test_ac_38_partial_information_transport(self):
        self.assertRunByGate("tests/inversion-transport.test.mjs")

    def test_ac_39_codex_launch_recipes(self):
        self.assertRunByGate("tests/codex-launch-recipes.test.mjs")

    def test_ac_40_codex_workflow_package(self):
        self.assertRunByGate("tests/codex-workflow-packaging.test.mjs")

    def test_ac_41_change_scoped_completeness(self):
        self.assertRunByGate("tests/gate-completeness-delta.test.mjs")


if __name__ == "__main__":
    unittest.main()
