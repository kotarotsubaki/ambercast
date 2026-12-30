"""Check edits from an unhooked delegate against the shared phase rules.

Keep the snapshot outside the repository so the output redirect does not
become part of the baseline. The driver brackets the entire delegation
without editing the worktree or workflow state between checks.

--since compares the before and after snapshots to judge only changes
across the delegation and protect earlier edits.
--base compares the merge base with HEAD, the index, and the worktree
to judge the whole branch, including committed work, before the docs review is closed.
Paths ignored by Git are outside the check, except in the workflow metadata directory.
"""

from __future__ import annotations

import argparse
from collections.abc import Sequence
from hashlib import sha256
import json
import os
from pathlib import Path
import re
import stat
import subprocess
import sys
from types import SimpleNamespace
from unittest.mock import patch

import guard_phase
from guard_git import _probe_env


METADATA = ".claude/impl"
OBJECT_ID = re.compile(r"(?:[0-9a-f]{40}|[0-9a-f]{64})")
DIGEST = re.compile(r"[0-9a-f]{64}")


def _git(*args: str, cwd: Path | None = None) -> bytes:
    return subprocess.run(
        ["git", "-c", "core.filemode=true", *args], cwd=cwd,
        capture_output=True, check=True, timeout=5,
        env=dict(_probe_env(), GIT_OPTIONAL_LOCKS="0"),
    ).stdout


def _records(output: bytes) -> list[str]:
    return [os.fsdecode(record) for record in output.split(b"\0") if record]


def _line(output: bytes) -> str:
    value = os.fsdecode(output).removesuffix("\n")
    if not value:
        raise ValueError("Git returned no repository evidence")
    return value


def _verify_context() -> tuple[Path, str, str]:
    root = Path(_line(_git("rev-parse", "--show-toplevel"))).resolve(strict=True)
    branch = _line(_git("symbolic-ref", "--quiet", "HEAD", cwd=root))
    issue = re.fullmatch(r"refs/heads/issues/([0-9]+)(?:-[a-z0-9]+)*", branch)
    if not issue:
        raise ValueError("An attached issue branch is required")
    metadata = root / METADATA
    state = metadata / f"issue-{issue[1]}.state"
    if not (stat.S_ISDIR(metadata.parent.lstat().st_mode)
            and stat.S_ISDIR(metadata.lstat().st_mode)
            and stat.S_ISREG(state.lstat().st_mode)):
        raise ValueError("The issue state must be a regular file on a symlink-free path")
    # Git can omit worktree changes on paths with either of these index flags.
    if any(record[0] == "S" or record[0].islower()
           for record in _records(_git("ls-files", "-v", "-z", cwd=root))):
        raise ValueError("The index contains assume-unchanged or skip-worktree paths")
    return root, branch, _line(_git("rev-parse", "--verify", "HEAD", cwd=root))


def _worktree_status(root: Path, name: str):
    """Inspect parents without following a link outside the worktree."""
    path = root
    parts = name.split("/")
    try:
        for part in parts:
            path = path / part
            mode = path.lstat().st_mode
            if stat.S_ISLNK(mode):
                return ["link", os.readlink(path)]
    except (FileNotFoundError, NotADirectoryError):
        return None
    if stat.S_ISDIR(mode):
        return None
    if not stat.S_ISREG(mode):
        raise ValueError(f"Unsupported file type at {name}")
    with path.open("rb") as stream:
        digest = sha256()
        for block in iter(lambda: stream.read(65536), b""):
            digest.update(block)
    return ["file", digest.hexdigest(), bool(mode & stat.S_IXUSR)]


def _path_statuses(root: Path, revision: str, *, head: str | None = None) -> dict:
    """Keep both sides of the index/worktree boundary, including merge stages."""
    diff = ("diff", "--name-only", "--no-ext-diff", "--no-renames", "-z")
    paths = set(_records(_git(*diff, revision, "--", cwd=root)))
    paths.update(_records(_git(*diff, "--cached", revision, "--", cwd=root)))
    if head is not None:
        # The index and worktree can both hide a committed change by matching the base.
        paths.update(_records(_git(*diff, revision, head, "--", cwd=root)))
    paths.update(_records(_git("ls-files", "--others", "--exclude-standard", "-z", cwd=root)))
    statuses = {name: {"worktree": _worktree_status(root, name), "index": {}} for name in paths}
    for record in _records(_git("ls-files", "--stage", "-z", cwd=root)):
        entry, name = record.split("\t", 1)
        if name in statuses:
            mode, blob, stage = entry.split()
            statuses[name]["index"][stage] = [mode, blob]
    return statuses


def _metadata_statuses(root: Path) -> dict:
    """Ignore ephemeral dot files while preserving metadata link identity."""
    def visit(directory: Path):
        for path in directory.iterdir():
            if not path.is_symlink() and path.is_dir():
                yield from visit(path)
            elif not path.name.startswith("."):
                name = path.relative_to(root).as_posix()
                yield name, _worktree_status(root, name)

    directory = root / METADATA
    if directory.parent.is_symlink():
        raise ValueError("Workflow metadata has a symlinked parent")
    if directory.is_symlink():
        return {METADATA: _worktree_status(root, METADATA)}
    return dict(visit(directory))


def _snapshot(root: Path, branch_ref: str, head: str) -> dict:
    return {
        "root": str(root), "branch": branch_ref, "head": head,
        "paths": _path_statuses(root, head), "metadata": _metadata_statuses(root),
    }


def _matches(pattern, value) -> bool:
    return isinstance(value, str) and bool(pattern.fullmatch(value))


def _valid_path(name: str) -> bool:
    # Validate lexical containment without resolving historical symlinks.
    return "\0" not in name and not {"", ".", ".."}.intersection(name.split("/"))


def _valid_worktree(value) -> bool:
    if not isinstance(value, list):
        return False
    if len(value) == 2 and value[0] == "link":
        return isinstance(value[1], str) and bool(value[1]) and "\0" not in value[1]
    return (len(value) == 3 and value[0] == "file"
            and _matches(DIGEST, value[1]) and type(value[2]) is bool)


def _valid_path_status(value) -> bool:
    if not isinstance(value, dict) or value.keys() != {"index", "worktree"}:
        return False
    worktree, index = value["worktree"], value["index"]
    return (worktree is None or _valid_worktree(worktree)) and isinstance(index, dict) and all(
        stage in {"0", "1", "2", "3"} and isinstance(entry, list) and len(entry) == 2
        and entry[0] in ("100644", "100755", "120000", "160000") and _matches(OBJECT_ID, entry[1])
        for stage, entry in index.items()
    )


def _load_snapshot(path: str, root: Path, branch: str) -> dict:
    snapshot = json.loads(Path(path).read_text(encoding="utf-8"))
    if (
        not isinstance(snapshot, dict)
        or snapshot.keys() != {"root", "branch", "head", "paths", "metadata"}
        or snapshot["root"] != str(root) or snapshot["branch"] != branch
        or not _matches(OBJECT_ID, snapshot["head"])
        or not isinstance(snapshot["paths"], dict)
        or not isinstance(snapshot["metadata"], dict)
        or not all(_valid_path(name) and _valid_path_status(status)
                   for name, status in snapshot["paths"].items())
        or not all(_valid_path(name) and _valid_worktree(status)
                   and (name.startswith(METADATA + "/") and not name.split("/")[-1].startswith(".")
                        or name == METADATA and status[0] == "link")
                   for name, status in snapshot["metadata"].items())
    ):
        raise ValueError("Invalid snapshot or snapshot from a different checkout or branch")
    return snapshot


def _changed(before: dict, after: dict) -> set[str]:
    return {name for name in before.keys() | after.keys() if before.get(name) != after.get(name)}


def _phase_violations(root: Path, paths: Sequence[str], current: dict) -> list[tuple[str, str]]:
    """Pin ownership for deleted paths and surface otherwise fail-open probes."""
    probes = guard_phase.subprocess
    failures = set()

    def run(*args, **kwargs):
        try:
            result = probes.run(*args, **kwargs, env=_probe_env())
        except (OSError, subprocess.SubprocessError) as error:
            failures.add(str(error))
            raise
        if result.returncode or not result.stdout.strip():
            failures.add(result.stderr.strip())
        return result

    violations = []
    wrapper = SimpleNamespace(run=run, SubprocessError=subprocess.SubprocessError)
    with patch.object(guard_phase, "resolve_owning_worktree", return_value=str(root)), \
            patch.object(guard_phase, "subprocess", wrapper):
        for name in paths:
            status = current.get(name)
            worktree = status["worktree"] if status else _worktree_status(root, name)
            index = status["index"] if status else {}
            if (worktree and worktree[0] == "link") or any(
                mode == "120000" for mode, _ in index.values()
            ):
                violations.append((name, "Symlink in the worktree path or index"))
            else:
                verdict = guard_phase.evaluate(str(root / name), {})
                if verdict is not None:
                    violations.append((name, verdict[1]))
    if failures:
        details = "\n".join(sorted(failures - {""}))
        message = "Shared phase guard Git probe failed or returned no evidence"
        raise ValueError(f"{message}: {details}" if details else message)
    return violations


def main(argv: Sequence[str] | None = None) -> int:
    """Give incomplete evidence priority over any collected violations."""
    parser = argparse.ArgumentParser(description=__doc__)
    modes = parser.add_mutually_exclusive_group(required=True)
    modes.add_argument("--snapshot", action="store_true")
    modes.add_argument("--since")
    modes.add_argument("--base")
    try:
        args = parser.parse_args(argv)
    except SystemExit as error:
        return 1 if error.code else 0
    try:
        root, branch, head = _verify_context()
        violations = {}
        if args.snapshot:
            print(json.dumps(_snapshot(root, branch, head)))
            return 0
        if args.since is not None:
            before = _load_snapshot(args.since, root, branch)
            after = _snapshot(root, branch, head)
            current = after["paths"]
            paths = _changed(before["paths"], current)
            for name in _changed(before["metadata"], after["metadata"]):
                violations[name] = "Workflow metadata changed. Revert nothing."
            if before["head"] != head:
                violations["HEAD"] = "HEAD changed. Revert nothing."
        else:
            parent = _line(_git("rev-parse", "--verify", "--end-of-options", args.base + "^{commit}", cwd=root))
            revision = _line(_git("merge-base", head, parent, cwd=root))
            current = _path_statuses(root, revision, head=head)
            paths = current.keys()
        for name, reason in _phase_violations(root, sorted(paths), current):
            violations.setdefault(name, reason)
    except subprocess.CalledProcessError as error:
        detail = os.fsdecode(error.stderr or b"").strip()
        print(f"Cannot check delegated edits: {detail or error}", file=sys.stderr)
        return 1
    except (OSError, ValueError, subprocess.SubprocessError, RecursionError) as error:
        print(f"Cannot check delegated edits: {error}", file=sys.stderr)
        return 1
    for name, reason in sorted(violations.items()):
        label = json.dumps(name) if not name.isprintable() or name.startswith('"') else name
        print(f"{label}: {reason}", file=sys.stderr)
    return 2 if violations else 0


if __name__ == "__main__":
    raise SystemExit(main())
