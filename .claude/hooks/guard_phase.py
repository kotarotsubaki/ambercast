#!/usr/bin/env python3
"""PreToolUse hook (Write/Edit): gate source and test edits on /implement progress.

- Source and test edits require an `issues/<N>` branch or
  a stack layer `issues/<N>-<slug>` (same grammar as guard_git.py; all
  layers of an issue share the issue's state file). During a rebase
  (detached HEAD) the original branch is resolved from .git/rebase-*/head-name
- the branch's state file `.claude/impl/issue-<N>.state` must exist
- Both require completion of `step05_plan_revised` (plan reviewed and revised)
- Test edits also require completion of `step08_docs_review` (docs-first reviewed)

Branch evidence deliberately distinguishes a detached worktree from unavailable
policy evidence. The shared Claude boundary remains fail-open, while the Codex
adapter observes policy probes and blocks when evidence is ambiguous. Evidence
required to establish repository ownership or recovery state cannot be empty.

Unclassified paths are outside this edit gate.
"""
from __future__ import annotations

import json
import os
import re
import subprocess
import sys


def resolve_owning_worktree(path: str, anchor_proj: str) -> str:
    """Return Git's worktree root for an edited path, or the session anchor.

    Git owns both worktree membership and symlink resolution, so asking it
    from the edited file's directory avoids reproducing either concern in the
    hook. A path outside every working tree retains the existing anchor and
    therefore preserves the ordinary non-worktree behavior.
    """
    directory = os.path.dirname(os.path.realpath(path))
    try:
        result = subprocess.run(
            ["git", "-C", directory, "rev-parse", "--show-toplevel"],
            capture_output=True,
            text=True,
            timeout=5,
        )
    except (OSError, subprocess.SubprocessError):
        return anchor_proj
    root = result.stdout.strip()
    return root if result.returncode == 0 and root else anchor_proj


def is_done(state, key):
    """Return whether all recorded entries for a step are complete.

    Stacked layers share the issue state, so a completed entry cannot hide
    unfinished work on another line. Keep this check identical in both guards
    because the pinned bundles cannot import a shared third module.
    """
    values = [
        value
        for name, separator, value in (line.partition("=") for line in state.splitlines())
        if separator and name == key
    ]
    return bool(values) and all(
        re.fullmatch(r"done(?:_\S+|[ \t]+\([ \t]*[^ \t].*\))?[ \t]*", value)
        for value in values
    )


def evaluate(path: str, data: dict) -> tuple[int, str] | None:
    """Return an edit-gate block after resolving the path's owning worktree."""
    anchor_proj = os.environ.get("CLAUDE_PROJECT_DIR") or os.getcwd()
    proj = resolve_owning_worktree(path, anchor_proj)
    try:
        # Git reports its physical worktree root, including when the edit came
        # through a symlink alias. Compare the physical paths so the first
        # relative component can be checked for a literal parent directory
        # marker. A name such as `..escape.test.ts` is still inside the tree.
        rel = os.path.relpath(os.path.realpath(path), os.path.realpath(proj))
    except ValueError:
        return None
    components = rel.split(os.sep)
    root = components[0]
    if root == os.pardir:
        return None

    # Shared test helpers can be documented during the docs-first phase.
    # Test cases take priority. Their pattern tolerates a trailing newline,
    # so a name with one is gated as a test even though support names require an exact end.
    is_test_case = bool(re.search(r"\.(test|spec)\.[cm]?[jt]sx?$", rel))
    in_test_tree = root in ("test", "tests")
    is_test_support = (
        not is_test_case
        and in_test_tree
        and "support" in components[1:-1]
        and bool(re.search(r"\.[cm]?[jt]sx?\Z", components[-1]))
    )
    in_src = root in ("src", "bin") or is_test_support
    in_tests = is_test_case or (in_test_tree and not is_test_support)
    if not (in_src or in_tests):
        return None

    try:
        git_dir_check = subprocess.run(
            ["git", "-C", proj, "rev-parse", "--git-dir"],
            capture_output=True, text=True, timeout=5,
        )
    except (OSError, subprocess.SubprocessError):
        return None
    if git_dir_check.returncode != 0 or not git_dir_check.stdout.strip():
        return None

    try:
        res = subprocess.run(
            ["git", "-C", proj, "symbolic-ref", "--quiet", "--short", "HEAD"],
            capture_output=True, text=True, timeout=5,
        )
    except (OSError, subprocess.SubprocessError):
        return None
    if res.returncode == 0 and res.stdout.strip():
        branch = res.stdout.strip()
    elif res.returncode == 1 and not res.stdout.strip():
        # Detached HEAD. Mid-rebase (gh stack rebase/sync) the flow is still on
        # a stack layer — recover the branch being rebased; otherwise block.
        # Resolve the git dir through git itself: in linked worktrees .git is a
        # file and rebase metadata lives in the worktree-specific git dir.
        try:
            gitdir_res = subprocess.run(
                ["git", "-C", proj, "rev-parse", "--absolute-git-dir"],
                capture_output=True, text=True, timeout=5,
            )
        except (OSError, subprocess.SubprocessError):
            return None
        if gitdir_res.returncode != 0 or not gitdir_res.stdout.strip():
            return None
        gitdir = gitdir_res.stdout.strip()
        branch = ""
        if gitdir:
            for d in ("rebase-merge", "rebase-apply"):
                try:
                    with open(os.path.join(gitdir, d, "head-name"), encoding="utf-8") as f:
                        branch = f.read().strip().removeprefix("refs/heads/")
                    break
                except OSError:
                    continue
        if not branch:
            return (
                2,
                "BLOCKED: detached HEAD outside a rebase — source/test edits are "
                "only allowed on an issues/<N> branch. See /implement.",
            )
    else:
        return None

    m = re.fullmatch(r"issues/([0-9]+)(?:-[a-z0-9]+)*", branch)
    if not m:
        return (
            2,
            f"BLOCKED: source/test edits are only allowed on an issues/<N> branch "
            f"or a stack layer issues/<N>-<slug> (current: {branch}). "
            "Start the /implement flow.",
        )

    state_path = os.path.join(proj, ".claude", "impl", f"issue-{m.group(1)}.state")
    try:
        with open(state_path, encoding="utf-8") as f:
            state = f.read()
    except FileNotFoundError:
        return (
            2,
            f"BLOCKED: missing state file {state_path}. "
            "Run /implement steps 1-5 before editing source.",
        )

    def done(key: str) -> bool:
        """Return whether the issue state records the gate as complete."""
        return is_done(state, key)

    if not done("step05_plan_revised"):
        return (
            2,
            "BLOCKED: plan review not complete (step05_plan_revised). "
            "Finish /implement steps 3-5 before touching src or tests.",
        )

    if in_tests and not done("step08_docs_review"):
        return (
            2,
            "BLOCKED: docs review not complete (step08_docs_review). "
            "Tests are written at step 9, after the docs-first review.",
        )

    return None


def main() -> int:
    """Apply source/test edit gates to hook input and print any block reason."""
    try:
        data = json.load(sys.stdin)
    except Exception:
        return 0
    if not isinstance(data, dict):
        return 0

    tool_input = data.get("tool_input")
    if not isinstance(tool_input, dict):
        return 0
    path = tool_input.get("file_path") or tool_input.get("notebook_path") or ""
    if not isinstance(path, str) or not path:
        return 0

    result = evaluate(path, data)
    if result is None:
        return 0

    exit_code, message = result
    print(message, file=sys.stderr)
    return exit_code


if __name__ == "__main__":
    sys.exit(main())
