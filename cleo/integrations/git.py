"""Small Git helpers for the productivity UI."""

from __future__ import annotations

import hashlib
import json
import os
import re
import subprocess
import tempfile
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from cleo.i18n import tr

_DIVERGENCE = re.compile(r"(ahead|behind) (\d+)")
_OBJECT_ID = re.compile(r"^[0-9a-f]{40,64}$")
_CHECKPOINT_VERSION = 1
_GIT_IDENTITY = {
    "GIT_AUTHOR_NAME": "Cleo",
    "GIT_AUTHOR_EMAIL": "checkpoint@cleo.local",
    "GIT_COMMITTER_NAME": "Cleo",
    "GIT_COMMITTER_EMAIL": "checkpoint@cleo.local",
}


@dataclass(frozen=True, slots=True)
class GitStatus:
    """只读的 Git 仓库状态快照。

    由 ``inspect_git_status`` 构造; 被 Textual productivity workspace 消费。
    """

    repo_root: str
    branch: str
    upstream: str | None
    ahead: int
    behind: int
    changes: tuple[str, ...]

    @property
    def dirty_count(self) -> int:
        """变更文件数量(``changes`` 长度), 供 console 渲染角标。"""
        return len(self.changes)


@dataclass(frozen=True, slots=True)
class GitUndoResult:
    """Summary of a completed working-tree rollback."""

    repo_root: str
    restored_count: int


@dataclass(frozen=True, slots=True)
class GitCheckpoint:
    """Git object references that bracket one productivity turn."""

    repo_root: str
    ref: str
    head: str
    before_worktree: str
    before_index: str
    after_worktree: str | None = None
    after_index: str | None = None

    def to_dict(self) -> dict[str, Any]:
        return {
            "version": _CHECKPOINT_VERSION,
            "repo_root": self.repo_root,
            "ref": self.ref,
            "head": self.head,
            "before_worktree": self.before_worktree,
            "before_index": self.before_index,
            "after_worktree": self.after_worktree,
            "after_index": self.after_index,
        }

    @classmethod
    def from_dict(cls, value: dict[str, Any]) -> GitCheckpoint:
        if value.get("version") != _CHECKPOINT_VERSION:
            raise ValueError(tr("git.invalid_git_revert_record_version"))
        fields = {
            name: str(value.get(name) or "")
            for name in (
                "repo_root",
                "ref",
                "head",
                "before_worktree",
                "before_index",
                "after_worktree",
                "after_index",
            )
        }
        if not fields["ref"].startswith("refs/cleo/undo/"):
            raise ValueError(tr("git.invalid_git_revert_record_reference"))
        for name in (
            "head",
            "before_worktree",
            "before_index",
            "after_worktree",
            "after_index",
        ):
            if not _OBJECT_ID.fullmatch(fields[name]):
                raise ValueError(tr("git.invalid_git_revert_record_object"))
        return cls(**fields)


def linked_worktree(cwd: str, path: str) -> str:
    """Accept only a different, live worktree root registered with this repository."""
    if not cwd or not Path(path).is_absolute():
        raise ValueError("Expected an absolute worktree path")
    target = Path(path).resolve(strict=True)
    current = _git(cwd, "rev-parse", "--show-toplevel")
    trees = _git(cwd, "worktree", "list", "--porcelain", "-z")
    if (current.returncode or trees.returncode or target == Path(current.stdout.strip()).resolve()
            or not any(record.startswith("worktree ") and
                       Path(record[9:].split("\0", 1)[0]).resolve() == target
                       for record in trees.stdout.split("\0\0"))):
        raise ValueError("Expected a linked worktree of this repository")
    common = _git(cwd, "rev-parse", "--git-common-dir")
    other = _git(str(target), "rev-parse", "--git-common-dir")
    root = _git(str(target), "rev-parse", "--show-toplevel")
    if (common.returncode or other.returncode or root.returncode
            or Path(root.stdout.strip()).resolve() != target
            or (Path(cwd) / common.stdout.strip()).resolve()
            != (target / other.stdout.strip()).resolve()):
        raise ValueError("Worktree is no longer available")
    return str(target)


def inspect_git_status(cwd: str) -> GitStatus | None:
    """Return a compact status without mutating the repository.

    由 CLI productivity TUI 以
    ``session.project_path`` 调用, 用于在界面展示分支与变更概览。
    参数:
        cwd: 待检查目录(通常是 session 的 project_path); 内部先解析
            repo 顶层再执行 ``git status --short --branch``。
    返回:
        ``GitStatus``; 目录不在 git 仓库内或 git 命令失败时返回 None
        (调用方按无状态处理)。
    """
    root_result = _git(cwd, "rev-parse", "--show-toplevel")
    if root_result.returncode != 0:
        return None
    repo_root = root_result.stdout.strip()
    status_result = _git(repo_root, "status", "--short", "--branch")
    if status_result.returncode != 0:
        return None

    lines = status_result.stdout.splitlines()
    header = lines[0].removeprefix("## ").strip() if lines else "HEAD"
    branch_part, _, divergence = header.partition(" [")
    branch, separator, upstream = branch_part.partition("...")
    if " " in branch:
        # Before the first commit, and on a detached HEAD, git prints a sentence here ("No commits
        # yet on <branch>", "HEAD (no branch)", translated in other locales). A ref name never
        # contains a space, so ask for the name itself.
        head = _git(repo_root, "symbolic-ref", "--short", "-q", "HEAD")
        branch = head.stdout.strip() if head.returncode == 0 else ""
    ahead = 0
    behind = 0
    for direction, value in _DIVERGENCE.findall(divergence):
        if direction == "ahead":
            ahead = int(value)
        else:
            behind = int(value)
    return GitStatus(
        repo_root=str(Path(repo_root).resolve()),
        branch=branch.strip() or "HEAD",
        upstream=upstream.strip() if separator else None,
        ahead=ahead,
        behind=behind,
        changes=tuple(lines[1:]),
    )


_UNTRACKED_DIFF_FILES = 50
_UNTRACKED_DIFF_BYTES = 1024 * 1024


def _untracked_diffs(repo_root: str, options: tuple[str, ...]) -> tuple[list[str], list[str]]:
    """Purpose: New-file diffs for untracked files, as ``git diff`` shows staged ones.

    Input: Repository root. Output: The diffs, and the untracked paths left out (beyond
    the first 50 files, over 1 MB, or unreadable). Ignored files are not listed.
    """
    listed = _git(repo_root, "ls-files", "--others", "--exclude-standard", "-z")
    paths = [path for path in listed.stdout.split("\0") if path] if listed.returncode == 0 else []
    diffs: list[str] = []
    skipped = paths[_UNTRACKED_DIFF_FILES:]
    for path in paths[:_UNTRACKED_DIFF_FILES]:
        try:
            too_large = (Path(repo_root) / path).stat().st_size > _UNTRACKED_DIFF_BYTES
        except OSError:
            too_large = True
        result = None if too_large else _git(
            repo_root, "diff", *options, "--no-index", "--",
            "/dev/null", path,
        )
        # --no-index exits with 1 when the files differ, which is always the case here.
        if result is not None and result.returncode in {0, 1} and result.stdout.strip():
            diffs.append(result.stdout.rstrip())
        else:
            skipped.append(path)
    return diffs, skipped


def read_git_diff(cwd: str, *, textconv: bool = False) -> str | None:
    """Return the current diff, with untracked files shown as new files.

    Untracked files that are too many, too large or unreadable retain a file diff header.
    """
    status = inspect_git_status(cwd)
    if status is None:
        return None

    # Automatic refresh must not launch a document converter for each changed binary.
    options = ("--no-ext-diff", "--no-color", "--textconv" if textconv else "--no-textconv")
    result = _git(status.repo_root, "diff", *options, "HEAD", "--")
    if result.returncode == 0:
        diff = result.stdout.rstrip()
    else:
        unstaged = _git(status.repo_root, "diff", *options, "--")
        staged = _git(
            status.repo_root,
            "diff",
            "--cached",
            *options,
            "--",
        )
        diff = "\n".join(
            part.rstrip()
            for part in (staged.stdout, unstaged.stdout)
            if part.strip()
        )

    untracked, skipped = _untracked_diffs(status.repo_root, options)
    diff = "\n".join(part for part in (diff, *untracked) if part)
    for path in skipped:
        left, right = (json.dumps(prefix + path) for prefix in ("a/", "b/"))
        placeholder = (f"diff --git {left} {right}\nnew file mode 100644\n"
                       "File contents not included (size, count or read limit).")
        diff = "\n".join(part for part in (diff, placeholder) if part)
    return diff


def create_git_checkpoint(cwd: str, checkpoint_id: str) -> GitCheckpoint | None:
    """Capture the index and working tree before one agent turn."""
    workspace = _read_workspace(cwd)
    if workspace is None:
        return None
    repo_root = workspace.repo_root

    head_id = workspace.head
    if head_id is None:
        head = _git(repo_root, "rev-parse", "--verify", "HEAD")
        if head.returncode != 0:
            raise ValueError(tr("git.the_git_repository_has_no_commits_so_a_revert_re"))
        head_id = head.stdout.strip()
    before_index_tree, before_worktree_tree = _snapshot_trees(repo_root, head_id, workspace)
    before_index = _commit_tree(repo_root, before_index_tree, None, "before index")
    before_worktree = _commit_tree(
        repo_root,
        before_worktree_tree,
        before_index,
        "before worktree",
    )
    # 16 hex digits identify a session's checkpoint within one repository; a full digest
    # pushed ".git/refs/cleo/undo/<ref>.lock" past Windows' 260-character limit (Q12).
    digest = hashlib.sha256(checkpoint_id.encode("utf-8")).hexdigest()[:16]
    ref = f"refs/cleo/undo/{digest}"
    updated = _git(repo_root, "update-ref", ref, before_worktree)
    if updated.returncode != 0:
        raise RuntimeError(_git_error(updated, tr("git.git_could_not_save_the_revert_record")))
    return GitCheckpoint(
        repo_root=repo_root,
        ref=ref,
        head=head_id,
        before_worktree=before_worktree,
        before_index=before_index,
    )


def finalize_git_checkpoint(checkpoint: GitCheckpoint) -> GitCheckpoint:
    """Capture the index and working tree after the same agent turn."""
    workspace = _validate_checkpoint_repository(checkpoint)
    after_index_tree, after_worktree_tree = _snapshot_trees(
        checkpoint.repo_root,
        checkpoint.head,
        workspace,
    )
    after_index = _commit_tree(
        checkpoint.repo_root,
        after_index_tree,
        checkpoint.before_worktree,
        "after index",
    )
    after_worktree = _commit_tree(
        checkpoint.repo_root,
        after_worktree_tree,
        after_index,
        "after worktree",
    )
    updated = _git(
        checkpoint.repo_root,
        "update-ref",
        checkpoint.ref,
        after_worktree,
        checkpoint.before_worktree,
    )
    if updated.returncode != 0:
        raise RuntimeError(_git_error(updated, tr("git.git_could_not_finish_the_revert_record")))
    return GitCheckpoint(
        repo_root=checkpoint.repo_root,
        ref=checkpoint.ref,
        head=checkpoint.head,
        before_worktree=checkpoint.before_worktree,
        before_index=checkpoint.before_index,
        after_worktree=after_worktree,
        after_index=after_index,
    )


def git_checkpoint_has_changes(value: dict[str, Any]) -> bool:
    """Purpose: Detect undoable tree changes, ignoring different snapshot commit IDs.

    Input: Completed checkpoint metadata. Output: Whether index or worktree differs.
    """
    checkpoint = GitCheckpoint.from_dict(value)
    for tree in ("worktree", "index"):
        result = _git(checkpoint.repo_root, "diff", "--quiet", "--no-ext-diff",
                      getattr(checkpoint, "before_" + tree),
                      getattr(checkpoint, "after_" + tree), "--")
        if result.returncode == 1:
            return True
        if result.returncode != 0:
            raise ValueError(tr("git.the_git_revert_record_is_unavailable"))
    return False


def read_git_checkpoint_diff(value: dict[str, Any] | GitCheckpoint) -> str:
    """Return the exact worktree diff captured by one completed agent turn."""
    checkpoint = value if isinstance(value, GitCheckpoint) else GitCheckpoint.from_dict(value)
    if checkpoint.after_worktree is None:
        raise ValueError(tr("git.the_latest_reply_s_git_revert_record_is_incomple"))
    result = _git(
        checkpoint.repo_root,
        "diff",
        "--no-ext-diff",
        "--no-textconv",
        "--no-color",
        checkpoint.before_worktree,
        checkpoint.after_worktree,
        "--",
        timeout=30,
    )
    if result.returncode != 0:
        raise RuntimeError(_git_error(result, tr("git.git_could_not_read_this_turn_s_changes")))
    return result.stdout.removesuffix("\n")


def undo_git_checkpoint(value: dict[str, Any] | GitCheckpoint) -> GitUndoResult:
    """Restore the state before one turn without discarding earlier changes."""
    checkpoint = value if isinstance(value, GitCheckpoint) else GitCheckpoint.from_dict(value)
    if checkpoint.after_worktree is None or checkpoint.after_index is None:
        raise ValueError(tr("git.the_latest_reply_s_git_revert_record_is_incomple"))
    workspace = _validate_checkpoint_repository(checkpoint)

    current_index_tree, current_worktree_tree = _snapshot_trees(
        checkpoint.repo_root,
        checkpoint.head,
        workspace,
    )
    after_index_tree = _tree_for_commit(checkpoint.repo_root, checkpoint.after_index)
    after_worktree_tree = _tree_for_commit(checkpoint.repo_root, checkpoint.after_worktree)
    if current_index_tree != after_index_tree or current_worktree_tree != after_worktree_tree:
        raise ValueError(tr("git.the_workspace_changed_after_the_reply_finished_a"))

    changed_paths = _changed_paths(
        checkpoint.repo_root,
        checkpoint.before_worktree,
        checkpoint.after_worktree,
    ) | _changed_paths(
        checkpoint.repo_root,
        checkpoint.before_index,
        checkpoint.after_index,
    )
    with tempfile.TemporaryDirectory(prefix="cleo-git-undo-") as temporary:
        patch = Path(temporary) / "revert.patch"
        reverse_patch = _write_patch(
            checkpoint.repo_root, checkpoint.after_worktree, checkpoint.before_worktree, patch,
        )
        if reverse_patch.returncode != 0:
            raise RuntimeError(_git_error(reverse_patch, tr(
                "git.git_could_not_create_this_turn_s_revert_patch",
            )))
        if patch.stat().st_size:
            checked = _git(
                checkpoint.repo_root, "apply", "--check", "--binary", str(patch), timeout=30,
            )
            if checked.returncode != 0:
                raise ValueError(_git_error(checked, tr(
                    "git.this_turn_s_changes_conflict_with_the_current_wo",
                )))
            applied = _git(checkpoint.repo_root, "apply", "--binary", str(patch), timeout=30)
            if applied.returncode != 0:
                raise RuntimeError(_git_error(applied, tr(
                    "git.git_could_not_apply_this_turn_s_revert_patch",
                )))

    restored_index = _git(checkpoint.repo_root, "read-tree", checkpoint.before_index)
    if restored_index.returncode != 0:
        _restore_after_worktree(checkpoint)
        raise RuntimeError(_git_error(restored_index, tr(
            "git.git_could_not_restore_the_staging_area_from_befo",
        )))

    _git(
        checkpoint.repo_root,
        "update-ref",
        "-d",
        checkpoint.ref,
        checkpoint.after_worktree,
    )
    return GitUndoResult(checkpoint.repo_root, len(changed_paths))


def discard_git_checkpoint(value: dict[str, Any] | GitCheckpoint) -> None:
    """Remove the private ref that keeps one checkpoint reachable."""
    checkpoint = value if isinstance(value, GitCheckpoint) else GitCheckpoint.from_dict(value)
    _git(checkpoint.repo_root, "update-ref", "-d", checkpoint.ref)


# The status that decides whether a snapshot may reuse HEAD's tree. Untracked files are
# listed one by one and filtered by the same exclude rules ``git add -A`` uses; submodule
# changes count whatever .gitmodules or diff.ignoreSubmodules say; and Git looks at every
# file itself instead of trusting a file-system monitor or the untracked-file cache.
_STATUS_ARGUMENTS = (
    "-c", "core.fsmonitor=false",
    "-c", "core.untrackedCache=false",
    "status", "--porcelain=v1", "--untracked-files=all", "--ignore-submodules=none", "-z",
)


@dataclass(frozen=True, slots=True)
class _Workspace:
    """What one checkpoint step learns about the repository before it snapshots.

    ``head`` and ``head_tree`` are None when the combined lookup failed (for example
    before the first commit); ``status`` is the NUL-separated porcelain status.
    """

    repo_root: str
    status: str
    head: str | None = None
    head_tree: str | None = None
    index_file: Path | None = None
    sparse_checkout_file: Path | None = None


def _read_workspace(cwd: str) -> _Workspace | None:
    """Purpose: Find the repository, HEAD and status with as few Git processes as possible.

    Input: Any directory. Output: A ``_Workspace``; None outside a repository or when Git
    cannot read the status, as ``inspect_git_status`` answers.
    """
    located = _git(
        cwd, "rev-parse", "--show-toplevel", "--git-path", "index",
        "--git-path", "info/sparse-checkout", "HEAD", "HEAD^{tree}", "--",
    )
    lines = located.stdout.splitlines()
    if (
        located.returncode == 0
        and len(lines) == 6
        and lines[5] == "--"
        and all(_OBJECT_ID.fullmatch(line) for line in lines[3:5])
    ):
        # --git-path answers relative to the directory Git ran in.
        repo_root, index_file, sparse_file, head, head_tree = lines[:5]
        found = {
            "head": head,
            "head_tree": head_tree,
            "index_file": Path(cwd) / index_file,
            "sparse_checkout_file": Path(cwd) / sparse_file,
        }
    else:
        root = _git(cwd, "rev-parse", "--show-toplevel")
        if root.returncode != 0:
            return None
        repo_root, found = root.stdout.strip(), {}
    status = _git(repo_root, *_STATUS_ARGUMENTS, timeout=30)
    if status.returncode != 0:
        return None
    return _Workspace(str(Path(repo_root).resolve()), status.stdout, **found)


def _clean_head_tree(workspace: _Workspace | None, head: str) -> str | None:
    """Purpose: Confirm that HEAD's tree already is both the index and the working tree.

    Input: The workspace read just before, and the HEAD commit the snapshot is for.
    Output: HEAD's tree when the status is empty and no index entry hides files from that
    status (sparse checkout, split index, skip-worktree or assume-unchanged); otherwise
    None, and the caller records both trees in full.
    """
    if (
        workspace is None
        or workspace.status != ""
        or workspace.head != head
        or workspace.head_tree is None
        or workspace.index_file is None
        or workspace.sparse_checkout_file is None
    ):
        return None
    try:
        # Any sparse-checkout pattern file, even one left after "disable", and the shared
        # files of a split index send the snapshot down the full path.
        if workspace.sparse_checkout_file.exists() or any(
            workspace.index_file.parent.glob("sharedindex.*")
        ):
            return None
    except OSError:
        return None
    # "H" marks an ordinary entry; "S" is skip-worktree and lowercase is assume-unchanged.
    entries = _git(workspace.repo_root, "ls-files", "-v", "-z", timeout=30)
    if entries.returncode != 0:
        return None
    if any(entry[:2] != "H " for entry in entries.stdout.split("\0") if entry):
        return None
    return workspace.head_tree


def _snapshot_trees(
    repo_root: str, head: str, workspace: _Workspace | None = None,
) -> tuple[str, str]:
    """Purpose: Record the index and the working tree as two Git trees.

    Input: Repository root, the HEAD commit, and the workspace from ``_read_workspace``
    when the caller has it. Output: ``(index tree, working tree)``. A confirmed clean
    checkout returns HEAD's tree twice, which is what the full path writes for it.
    """
    clean_tree = _clean_head_tree(workspace, head)
    if clean_tree is not None:
        return clean_tree, clean_tree

    index = _git(repo_root, "write-tree")
    if index.returncode != 0:
        raise RuntimeError(_git_error(index, tr("git.git_could_not_read_the_staging_area")))

    with tempfile.TemporaryDirectory(prefix="cleo-git-checkpoint-") as temporary:
        environment = {"GIT_INDEX_FILE": str(Path(temporary) / "index")}
        loaded = _git(repo_root, "read-tree", head, env=environment)
        if loaded.returncode != 0:
            raise RuntimeError(_git_error(loaded, tr(
                "git.git_could_not_initialize_the_revert_record",
            )))
        added = _git(
            repo_root,
            "add",
            "-A",
            "--",
            ".",
            env=environment,
            timeout=30,
        )
        if added.returncode != 0:
            raise RuntimeError(_git_error(added, tr(
                "git.git_could_not_record_the_current_workspace",
            )))
        worktree = _git(repo_root, "write-tree", env=environment)
        if worktree.returncode != 0:
            raise RuntimeError(_git_error(worktree, tr(
                "git.git_could_not_save_the_current_workspace",
            )))
    return index.stdout.strip(), worktree.stdout.strip()


def _commit_tree(repo_root: str, tree: str, parent: str | None, label: str) -> str:
    arguments = ["commit-tree", tree]
    if parent is not None:
        arguments.extend(("-p", parent))
    arguments.extend(("-m", f"Cleo undo checkpoint: {label}"))
    committed = _git(repo_root, *arguments, env=_GIT_IDENTITY)
    if committed.returncode != 0:
        raise RuntimeError(_git_error(committed, tr("git.git_could_not_create_the_revert_object")))
    return committed.stdout.strip()


def _tree_for_commit(repo_root: str, commit: str) -> str:
    result = _git(repo_root, "rev-parse", f"{commit}^{{tree}}")
    if result.returncode != 0:
        raise ValueError(tr("git.the_latest_reply_s_git_revert_object_is_no_longe"))
    return result.stdout.strip()


def _changed_paths(repo_root: str, before: str, after: str) -> set[str]:
    result = _git(repo_root, "diff", "--name-only", before, after, "--", timeout=30)
    if result.returncode != 0:
        raise RuntimeError(_git_error(result, tr("git.git_could_not_read_this_turn_s_changes")))
    return {line for line in result.stdout.splitlines() if line}


def _validate_checkpoint_repository(checkpoint: GitCheckpoint) -> _Workspace:
    """Purpose: Refuse a checkpoint whose repository or HEAD is no longer the same.

    Input: The checkpoint. Output: The workspace read for ``_snapshot_trees``.
    """
    workspace = _read_workspace(checkpoint.repo_root)
    if workspace is None:
        raise ValueError(tr("service.the_working_directory_is_not_a_git_repository_so"))
    if os.path.normcase(workspace.repo_root) != os.path.normcase(checkpoint.repo_root):
        raise ValueError(tr("git.the_git_revert_record_does_not_belong_to_the_cur"))
    head = workspace.head
    if head is None:
        verified = _git(checkpoint.repo_root, "rev-parse", "--verify", "HEAD")
        head = verified.stdout.strip() if verified.returncode == 0 else None
    if head != checkpoint.head:
        raise ValueError(tr("git.git_head_changed_during_this_reply_automatic_rev"))
    return workspace


def _restore_after_worktree(checkpoint: GitCheckpoint) -> None:
    if checkpoint.after_worktree is None:
        return
    with tempfile.TemporaryDirectory(prefix="cleo-git-undo-") as temporary:
        patch = Path(temporary) / "restore.patch"
        forward_patch = _write_patch(
            checkpoint.repo_root, checkpoint.before_worktree, checkpoint.after_worktree, patch,
        )
        if forward_patch.returncode == 0 and patch.stat().st_size:
            _git(checkpoint.repo_root, "apply", "--binary", str(patch), timeout=30)


def _write_patch(
    repo_root: str, before: str, after: str, path: Path,
) -> subprocess.CompletedProcess[str]:
    """Purpose: Write the patch that turns ``before`` into ``after`` for ``git apply``.

    Input: Two tree-ish names and the file to write. Output: The ``git diff`` result.
    Git writes the file and reads it back itself: a pipe through Python's text mode
    rewrites line endings on Windows, which breaks binary patches and LF files. Diff
    drivers stay off, because a converter's text cannot restore the file it came from.
    """
    return _git(
        repo_root, "diff", "--binary", "--full-index", "--no-ext-diff", "--no-textconv",
        f"--output={path}", before, after, "--", timeout=30,
    )


def _git_error(result: subprocess.CompletedProcess[str], fallback: str) -> str:
    detail = (result.stderr or result.stdout).strip()
    return detail or fallback


def _git(
    cwd: str,
    *args: str,
    env: dict[str, str] | None = None,
    timeout: int = 5,
) -> subprocess.CompletedProcess[str]:
    """执行一次 git 子命令(带 5 秒超时, 不抛异常)。

    参数:
        cwd: 工作目录, 来自 ``inspect_git_status``。
        *args: git 子命令及参数。
    返回:
        ``CompletedProcess``; git 不可用或超时时返回 returncode=1 的
        合成结果, 由调用方按失败分支处理。
    """
    try:
        return subprocess.run(
            # core.longpaths lets Git for Windows work past MAX_PATH; others ignore it.
            ["git", "-c", "core.longpaths=true", "-C", cwd, *args],
            stdin=subprocess.DEVNULL,
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=timeout,
            check=False,
            env=None if env is None else {**os.environ, **env},
        )
    except (OSError, subprocess.TimeoutExpired):
        return subprocess.CompletedProcess(["git", *args], 1, "", "")
