"""Exercise the delegated-edit check against isolated Git worktrees."""

import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest


CHECKER = Path(__file__).resolve().with_name("check_delegated_edits.py")
STATE = ".claude/impl/issue-553.state"
PLAN_DONE = "step05_plan_revised=done\n"
DOCS_DONE = PLAN_DONE + "step08_docs_review=done\n"
TEST = "test/unit/a.test.ts"
SRC = "src/a.ts"


class DelegatedEditsTests(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.sandbox = Path(directory.name).resolve()
        self.root = self.sandbox / "repo"
        self.root.mkdir()
        self.baseline = self.sandbox / "baseline.json"
        self.env = {
            key: value for key, value in os.environ.items()
            if not key.startswith("GIT_") and key != "CLAUDE_PROJECT_DIR"
        }
        self.env.update(GIT_CONFIG_NOSYSTEM="1", GIT_CONFIG_GLOBAL=os.devnull)
        self.git("init", "--initial-branch=main", "--template=")
        self.git("config", "user.name", "Delegated edits fixture")
        self.git("config", "user.email", "fixture@example.invalid")
        self.git("config", "core.filemode", "true")
        self.git("config", "core.symlinks", "true")
        self.write(".gitignore", ".claude/impl/\n")
        self.write(SRC)
        self.write(TEST)
        self.write("test/unit/deleted.test.ts")
        self.git("add", ".")
        self.git("commit", "-qm", "Baseline")
        self.git("switch", "-qc", "issues/553")
        self.write(STATE, PLAN_DONE)

    def git(self, *args, input=None):
        return subprocess.run(
            ["git", *args], cwd=self.root, env=self.env, input=input,
            capture_output=True, text=True, check=True, timeout=15,
        ).stdout.strip()

    def write(self, name, content="original\n"):
        path = self.root / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(content, encoding="utf-8")

    def check(self, *args, cwd=None, env=None):
        return subprocess.run(
            [sys.executable, "-B", str(CHECKER), *map(str, args)],
            cwd=cwd or self.root, env=env or self.env, capture_output=True,
            text=True, encoding="utf-8", check=False, timeout=20,
        )

    def expect(self, result, code, *paths):
        self.assertEqual(result.returncode, code, result.stderr)
        if code == 2:
            lines = result.stderr.splitlines()
            self.assertEqual(len(lines), len(paths), result.stderr)
            for path in paths:
                prefix = f"{path}: "
                self.assertTrue(
                    any(line.startswith(prefix) and line[len(prefix):].strip() for line in lines),
                    result.stderr,
                )

    def snapshot(self, *, cwd=None):
        result = self.check("--snapshot", cwd=cwd)
        self.expect(result, 0)
        baseline = json.loads(result.stdout)
        self.baseline.write_text(result.stdout, encoding="utf-8")
        return baseline

    def since(self, *, cwd=None):
        return self.check("--since", self.baseline, cwd=cwd)

    def test_source_and_test_support_are_allowed_on_a_stack_layer_from_a_subdirectory(self):
        self.git("switch", "-qc", "issues/553-docs-first")
        self.snapshot(cwd=self.root / "src")
        self.write(SRC, "delegated\n")
        self.write("test/support/a.ts")
        self.expect(self.since(), 0)

    def test_test_changes_before_step08_name_every_path_including_rename_destination(self):
        self.snapshot()
        added = "test/unit/追加 with spaces.test.ts"
        deleted = "test/unit/deleted.test.ts"
        destination = "test/unit/renamed.test.ts"
        self.write(added)
        self.write(TEST, "changed\n")
        (self.root / deleted).unlink()
        self.git("mv", SRC, destination)
        result = self.since()
        self.expect(result, 2, added, TEST, deleted, destination)
        self.assertIn("step08_docs_review", result.stderr)

    def test_source_is_blocked_before_step05(self):
        self.write(STATE, "")
        self.snapshot()
        self.write(SRC, "changed\n")
        result = self.since()
        self.expect(result, 2, SRC)
        self.assertIn("step05_plan_revised", result.stderr)

    def test_deleted_path_uses_verified_checkout_state(self):
        deleted = "test/nested/deleted.test.ts"
        self.write(deleted)
        self.git("add", "--", deleted)
        self.git("commit", "-qm", "Add test in a separate directory")
        other = self.sandbox / "other"
        self.git("clone", "-q", "--", str(self.root), str(other))
        state = other / STATE
        state.parent.mkdir(parents=True)
        state.write_text(DOCS_DONE, encoding="utf-8")
        self.snapshot()
        (self.root / deleted).unlink()
        (self.root / deleted).parent.rmdir()
        result = self.check(
            "--since", self.baseline, cwd=self.root / "src",
            env=dict(self.env, CLAUDE_PROJECT_DIR=str(other)),
        )
        self.expect(result, 2, deleted)
        self.assertIn("step08_docs_review", result.stderr)

    def test_preexisting_staged_unstaged_and_untracked_edits_only_count_when_changed(self):
        unstaged = "test/unit/deleted.test.ts"
        untracked = "test/unit/untracked.test.ts"
        self.write(TEST, "staged\n")
        self.git("add", TEST)
        self.write(unstaged, "unstaged\n")
        self.write(untracked)
        self.snapshot()
        self.expect(self.since(), 0)
        self.write(untracked, "changed again\n")
        self.expect(self.since(), 2, untracked)
        self.write(untracked)
        self.git("restore", "--source=HEAD", "--staged", "--worktree", "--", TEST)
        self.expect(self.since(), 2, TEST)

    def test_staging_existing_worktree_content_changes_the_snapshot(self):
        self.write(TEST, "already edited\n")
        self.snapshot()
        self.git("add", TEST)
        self.expect(self.since(), 2, TEST)

    def test_executable_bit_changes_in_worktree_and_index(self):
        self.write(TEST, "already edited\n")
        self.git("add", TEST)
        self.snapshot()
        path = self.root / TEST
        mode = path.stat().st_mode
        path.chmod(mode | 0o111)
        self.expect(self.since(), 2, TEST)
        path.chmod(mode)
        self.git("update-index", "--chmod=+x", TEST)
        self.expect(self.since(), 2, TEST)

    def test_changes_to_nonzero_index_stages_are_detected(self):
        head = self.git("rev-parse", f"HEAD:{TEST}")
        other = self.git("hash-object", "-w", "--stdin", input="other\n")
        self.git("update-index", "--force-remove", "--", TEST)
        self.git("update-index", "--index-info", input=f"100644 {head} 2\t{TEST}\n100644 {other} 3\t{TEST}\n")
        self.snapshot()
        self.git("update-index", "--index-info", input=f"100644 {other} 2\t{TEST}\n")
        self.expect(self.since(), 2, TEST)

    def test_added_symlink_is_rejected_even_outside_phase_gated_paths(self):
        self.snapshot()
        (self.root / "alias").symlink_to(SRC)
        self.expect(self.since(), 2, "alias")

    def test_index_symlink_is_rejected_with_regular_worktree_file(self):
        self.write("alias", SRC)
        self.snapshot()
        blob = self.git("hash-object", "alias")
        self.git("update-index", "--add", "--cacheinfo", f"120000,{blob},alias")
        self.expect(self.since(), 2, "alias")

    def test_symlinked_parent_rejects_tracked_child(self):
        self.snapshot()
        (self.root / "src").rename(self.sandbox / "moved-source")
        (self.root / "src").symlink_to(self.sandbox / "moved-source", target_is_directory=True)
        result = self.since()
        self.assertEqual(result.returncode, 2, result.stderr)
        self.assertTrue(any(line.startswith(f"{SRC}: ") for line in result.stderr.splitlines()), result.stderr)

    def test_since_judges_the_current_path_after_a_symlink_is_removed_or_replaced(self):
        for name, replacement in (("removed", None), ("replaced", "regular file\n")):
            with self.subTest(name=name):
                path = self.root / name
                path.symlink_to(SRC)
                self.snapshot()
                path.unlink()
                if replacement is not None:
                    self.write(name, replacement)
                self.expect(self.since(), 0)

    def test_workflow_metadata_changes_are_reported_and_stop_markers_are_ignored(self):
        plan = ".claude/impl/issue-553-plan.md"
        review = ".claude/impl/reviews/docs.md"
        self.write(plan)
        self.write(review)
        self.write(".claude/impl/.guard-stop-old")
        self.snapshot()
        (self.root / ".claude/impl/.guard-stop-old").unlink()
        self.write(".claude/impl/.guard-stop-new")
        self.expect(self.since(), 0)
        self.write(plan, "changed\n")
        (self.root / review).unlink()
        self.write(STATE, DOCS_DONE)
        self.write(TEST, "delegated\n")
        (self.root / "alias").symlink_to(SRC)
        result = self.since()
        self.expect(result, 2, plan, review, STATE, "alias")
        for path in (plan, review, STATE):
            self.assertRegex(result.stderr, rf"(?im)^{path}: .*revert nothing")

    def test_metadata_link_to_identical_content_is_reported(self):
        plan = ".claude/impl/issue-553-plan.md"
        self.write(plan)
        (self.sandbox / "same-content").write_bytes((self.root / plan).read_bytes())
        self.snapshot()
        (self.root / plan).unlink()
        (self.root / plan).symlink_to(self.sandbox / "same-content")
        self.expect(self.since(), 2, plan)

    def test_deleting_workflow_state_makes_a_check_inconclusive(self):
        self.snapshot()
        (self.root / STATE).unlink()
        self.write(TEST, "changed\n")
        self.expect(self.since(), 1)

    def test_symlinked_state_components_make_all_modes_inconclusive(self):
        self.snapshot()
        for name in (STATE, ".claude/impl", ".claude"):
            with self.subTest(name=name):
                path = self.root / name
                target = self.sandbox / "moved-state"
                path.rename(target)
                path.symlink_to(target)
                try:
                    for args in (("--snapshot",), ("--since", self.baseline), ("--base", "main")):
                        with self.subTest(mode=args[0]):
                            self.expect(self.check(*args), 1)
                finally:
                    path.unlink()
                    target.rename(path)

    def test_since_names_a_violating_path_replaced_by_a_directory(self):
        self.snapshot()
        (self.root / TEST).unlink()
        self.write(f"{TEST}/child.ts")
        self.expect(self.since(), 2, TEST, f"{TEST}/child.ts")

    def test_nonprintable_and_quote_prefixed_violation_paths_are_json_strings(self):
        self.snapshot()
        newline = "test/unit/line\nbreak.test.ts"
        quoted = '"alias'
        self.write(newline)
        (self.root / quoted).symlink_to(SRC)
        self.expect(self.since(), 2, json.dumps(newline), json.dumps(quoted))

    def test_help_explains_the_comparisons_and_their_purposes(self):
        result = self.check("--help")
        self.expect(result, 0)
        help_text = " ".join(result.stdout.split())
        self.assertIn(
            "--since compares the before and after snapshots to judge only changes "
            "across the delegation and protect earlier edits.", help_text,
        )
        self.assertIn(
            "--base compares the merge base with HEAD, the index, and the worktree "
            "to judge the whole branch, including committed work, before the docs review is closed.",
            help_text,
        )

    def test_advancing_head_is_reported_on_the_same_branch(self):
        self.snapshot()
        self.git("commit", "--allow-empty", "-qm", "Delegate moved HEAD")
        self.write(TEST, "delegated\n")
        result = self.since()
        self.expect(result, 2, "HEAD", TEST)
        self.assertRegex(result.stderr, r"(?im)^HEAD: .*revert nothing")

    def test_snapshot_from_another_root_or_branch_is_rejected(self):
        self.snapshot()
        other = self.sandbox / "other"
        self.git("clone", "-q", "--", str(self.root), str(other))
        state = other / STATE
        state.parent.mkdir(parents=True)
        state.write_text(PLAN_DONE, encoding="utf-8")
        self.expect(self.since(cwd=other), 1)
        self.git("switch", "-qc", "issues/553-other")
        self.expect(self.since(), 1)

    def test_main_detached_head_and_missing_state_are_rejected(self):
        self.git("switch", "-q", "main")
        self.expect(self.check("--snapshot"), 1)
        self.git("switch", "-q", "--detach")
        self.expect(self.check("--snapshot"), 1)
        self.git("switch", "-q", "issues/553")
        (self.root / STATE).unlink()
        self.expect(self.check("--snapshot"), 1)

    def test_unreadable_corrupt_and_wrong_shape_snapshots_are_rejected(self):
        self.expect(self.since(), 1)
        valid = self.snapshot()
        for invalid in ("{", "[]", "{}", json.dumps(dict.fromkeys(valid, None))):
            with self.subTest(invalid=invalid):
                self.baseline.write_text(invalid, encoding="utf-8")
                self.expect(self.since(), 1)

    def test_bad_arguments_and_unknown_base_are_rejected(self):
        for args in ((), ("--snapshot", "--base", "main"), ("--base",), ("--base", "unknown-ref")):
            with self.subTest(args=args):
                self.expect(self.check(*args), 1)

    def test_unknown_base_reports_git_stderr(self):
        result = self.check("--base", "unknown-ref")
        self.expect(result, 1)
        self.assertIn("fatal: Needed a single revision", result.stderr)

    def test_foreign_git_directory_cannot_redirect_phase_branch_probe(self):
        other = self.sandbox / "other"
        self.git("clone", "-q", "--branch", "main", "--", str(self.root), str(other))
        self.snapshot()
        self.write(TEST, "changed\n")
        result = self.check(
            "--since", self.baseline,
            env=dict(self.env, GIT_DIR=str(other / ".git")),
        )
        self.expect(result, 2, TEST)
        self.assertIn("step08_docs_review", result.stderr)

    def test_foreign_index_cannot_hide_staged_edit(self):
        other = self.sandbox / "other"
        self.git("clone", "-q", "--", str(self.root), str(other))
        self.snapshot()
        self.write(TEST, "staged\n")
        self.git("add", TEST)
        self.git("restore", "--source=HEAD", "--worktree", "--", TEST)
        result = self.check(
            "--since", self.baseline,
            env=dict(self.env, GIT_INDEX_FILE=str(other / ".git" / "index")),
        )
        self.expect(result, 2, TEST)

    def test_snapshot_rejects_outside_paths_and_individual_invalid_statuses(self):
        self.write(TEST, "changed\n")
        valid = self.snapshot()
        for field, path in (("paths", TEST), ("metadata", STATE)):
            for invalid_path in ("../outside", str(self.sandbox / "outside")):
                with self.subTest(field=field, path=invalid_path):
                    entries = dict(valid[field])
                    entries[invalid_path] = entries.pop(path)
                    self.baseline.write_text(json.dumps(dict(valid, **{field: entries})), encoding="utf-8")
                    self.expect(self.since(), 1)
            with self.subTest(field=field, invalid_status=True):
                entries = dict(valid[field], **{path: False})
                self.baseline.write_text(json.dumps(dict(valid, **{field: entries})), encoding="utf-8")
                self.expect(self.since(), 1)
        invalid = dict(valid["paths"][TEST], index=False)
        entries = dict(valid["paths"], **{TEST: invalid})
        self.baseline.write_text(json.dumps(dict(valid, paths=entries)), encoding="utf-8")
        self.expect(self.since(), 1)

    def test_hidden_index_flags_make_all_modes_inconclusive(self):
        self.snapshot()
        for flag in ("assume-unchanged", "skip-worktree"):
            with self.subTest(flag=flag):
                self.git("update-index", f"--{flag}", TEST)
                try:
                    self.expect(self.check("--snapshot"), 1)
                    self.expect(self.since(), 1)
                    self.expect(self.check("--base", "main"), 1)
                finally:
                    self.git("update-index", f"--no-{flag}", TEST)

    def test_inner_probe_failures_take_precedence_over_a_path_violation(self):
        self.snapshot()
        self.write(TEST, "changed\n")
        (self.root / "alias").symlink_to(SRC)
        harness = """
import subprocess
import sys
from pathlib import Path
from unittest.mock import patch

checker_file, baseline, response = sys.argv[1:]
sys.path.insert(0, str(Path(checker_file).parent))
import check_delegated_edits as checker
import guard_phase

real_run = subprocess.run
outer_successes = []
injections = []

def outer_run(args, **kwargs):
    result = real_run(args, **kwargs)
    if args[0] == "git" and result.returncode == 0:
        outer_successes.append(args)
    return result

def guard_run(args, **kwargs):
    if args[-2:] != ["rev-parse", "--git-dir"]:
        return real_run(args, **kwargs)
    assert outer_successes, "the outer Git probes did not succeed"
    injections.append(args)
    if response == "timeout":
        raise subprocess.TimeoutExpired(args, kwargs["timeout"])
    return subprocess.CompletedProcess(args, int(response), "", "fatal: probe failed" if response == "7" else "")

with patch.object(subprocess, "run", outer_run):
    with patch.object(guard_phase, "subprocess", type("Probe", (), {
        "run": staticmethod(guard_run), "SubprocessError": subprocess.SubprocessError,
    })):
        result = checker.main(["--since", baseline])
assert injections, "the shared guard never received the injected failure"
sys.exit(result)
"""
        for response in ("7", "0", "timeout"):
            with self.subTest(response=response):
                result = subprocess.run(
                    [sys.executable, "-B", "-c", harness, str(CHECKER), str(self.baseline), response],
                    cwd=self.root, env=self.env, capture_output=True, text=True, check=False, timeout=20,
                )
                self.expect(result, 1)
                self.assertNotIn("Traceback", result.stderr)
                self.assertNotIn("SyntaxError", result.stderr)
                if response == "7":
                    self.assertIn("fatal: probe failed", result.stderr)

    def test_base_checks_committed_test_edit_before_and_after_docs_review(self):
        self.write(TEST, "committed\n")
        self.git("commit", "-qam", "Delegated test edit")
        self.expect(self.check("--base", "main"), 2, TEST)
        self.write(STATE, DOCS_DONE)
        self.expect(self.check("--base", "main"), 0)

    def test_base_checks_worktree_only_edit(self):
        self.write(TEST, "worktree only\n")
        self.expect(self.check("--base", "main"), 2, TEST)

    def test_base_checks_committed_test_edit_even_when_index_and_worktree_match_base(self):
        self.write(TEST, "committed change\n")
        self.git("commit", "-qam", "Commit test change")
        self.git("restore", "--source=main", "--staged", "--worktree", "--", TEST)
        self.expect(self.check("--base", "main"), 2, TEST)

    def test_base_checks_index_only_edit(self):
        self.write(TEST, "index only\n")
        self.git("add", TEST)
        self.git("restore", "--source=HEAD", "--worktree", "--", TEST)
        self.expect(self.check("--base", "main"), 2, TEST)

    def test_base_checks_untracked_test(self):
        path = "test/unit/untracked.test.ts"
        self.write(path)
        self.expect(self.check("--base", "main"), 2, path)

    def test_base_uses_merge_base_when_parent_has_advanced(self):
        self.git("switch", "-qc", "issues/553-parent")
        self.write(SRC, "parent layer\n")
        self.git("commit", "-qam", "Parent layer")
        self.git("switch", "-qc", "issues/553-child")
        self.write(TEST, "child test\n")
        self.git("commit", "-qam", "Child layer")
        self.git("switch", "-q", "issues/553-parent")
        self.write("test/unit/parent-only.test.ts")
        self.git("add", ".")
        self.git("commit", "-qm", "Parent advanced")
        self.git("switch", "-q", "issues/553-child")
        self.expect(self.check("--base", "issues/553-parent"), 2, TEST)


if __name__ == "__main__":
    unittest.main()
