from __future__ import annotations

import subprocess

import pytest

from cleo.desktop.projection import changes_from_diff
from cleo.integrations.git import (
    create_git_checkpoint,
    finalize_git_checkpoint,
    git_checkpoint_has_changes,
    inspect_git_status,
    read_git_checkpoint_diff,
    read_git_diff,
    undo_git_checkpoint,
)


def _git(cwd, *args: str) -> None:
    subprocess.run(
        ["git", "-C", str(cwd), *args],
        check=True,
        capture_output=True,
        text=True,
    )


def _git_output(cwd, *args: str) -> str:
    return subprocess.run(
        ["git", "-C", str(cwd), *args],
        check=True,
        capture_output=True,
        text=True,
    ).stdout


def test_status_names_the_branch_of_a_repository_without_commits(tmp_path) -> None:
    """Before the first commit git prints "No commits yet on <branch>"; the name is the branch."""
    _git(tmp_path, "init")
    _git(tmp_path, "checkout", "-b", "trunk")

    status = inspect_git_status(str(tmp_path))

    assert status is not None
    assert status.branch == "trunk"
    assert status.upstream is None


def test_status_of_a_detached_head_has_no_sentence_for_a_branch(tmp_path) -> None:
    _git(tmp_path, "init")
    _git(tmp_path, "config", "user.email", "test@example.com")
    _git(tmp_path, "config", "user.name", "Test")
    (tmp_path / "a.txt").write_text("a", encoding="utf-8")
    _git(tmp_path, "add", "a.txt")
    _git(tmp_path, "commit", "-m", "first")
    _git(tmp_path, "checkout", "--detach")

    status = inspect_git_status(str(tmp_path))

    assert status is not None
    assert status.branch == "HEAD"


def test_undo_visibility_uses_tree_changes_instead_of_checkpoint_commit_ids(tmp_path):
    from cleo.desktop.service import DesktopService

    _git(tmp_path, "init")
    _git(tmp_path, "config", "user.email", "test@example.com")
    _git(tmp_path, "config", "user.name", "Test")
    tracked = tmp_path / "tracked.txt"
    tracked.write_text("before")
    _git(tmp_path, "add", ".")
    _git(tmp_path, "commit", "-m", "initial")
    before = create_git_checkpoint(str(tmp_path), "no-op")
    after = finalize_git_checkpoint(before)
    assert before.before_worktree != after.after_worktree
    assert not DesktopService._can_undo({"undo_checkpoint": after.to_dict()})
    before = create_git_checkpoint(str(tmp_path), "changed")
    tracked.write_text("after")
    after = finalize_git_checkpoint(before)
    assert DesktopService._can_undo({"undo_checkpoint": after.to_dict()})
    assert not DesktopService._can_undo({
        "undo_checkpoint": after.to_dict(), "undo_checkpoint_shared": True,
    })
    assert not DesktopService._can_undo({})


def test_read_git_diff_shows_untracked_files_as_new_files(tmp_path) -> None:
    _git(tmp_path, "init")
    _git(tmp_path, "config", "user.email", "test@example.com")
    _git(tmp_path, "config", "user.name", "Test User")
    tracked = tmp_path / "tracked.txt"
    tracked.write_text("before\n", encoding="utf-8")
    _git(tmp_path, "add", "tracked.txt")
    _git(tmp_path, "commit", "-m", "initial")

    tracked.write_text("after\n", encoding="utf-8")
    (tmp_path / "new.txt").write_text("new\n", encoding="utf-8")

    diff = read_git_diff(str(tmp_path))

    assert diff is not None
    assert "-before" in diff
    assert "+after" in diff
    assert "diff --git a/new.txt b/new.txt\nnew file mode" in diff
    assert "+new" in diff
    assert "Untracked files (contents not included):" not in diff
    assert [change["path"] for change in changes_from_diff(diff)] == ["tracked.txt", "new.txt"]
    assert changes_from_diff(diff)[1]["status"] == "added"


def test_read_git_diff_lists_large_untracked_files_by_name(tmp_path, monkeypatch) -> None:
    import cleo.integrations.git as git_module

    _git(tmp_path, "init")
    _git(tmp_path, "config", "user.email", "test@example.com")
    _git(tmp_path, "config", "user.name", "Test User")
    (tmp_path / "tracked.txt").write_text("before\n", encoding="utf-8")
    _git(tmp_path, "add", "tracked.txt")
    _git(tmp_path, "commit", "-m", "initial")
    (tmp_path / "big.log").write_text("x" * 64, encoding="utf-8")
    (tmp_path / ".gitignore").write_text("ignored.txt\n", encoding="utf-8")
    (tmp_path / "ignored.txt").write_text("secret\n", encoding="utf-8")
    monkeypatch.setattr(git_module, "_UNTRACKED_DIFF_BYTES", 32)

    diff = read_git_diff(str(tmp_path))

    assert diff is not None
    changes = {change["path"]: change for change in changes_from_diff(diff)}
    assert set(changes) == {".gitignore", "big.log"}
    assert changes["big.log"]["status"] == "added"
    assert "contents not included" in changes["big.log"]["diff"]
    assert "big.log" not in changes[".gitignore"]["diff"]
    assert "diff --git a/.gitignore b/.gitignore" in diff
    assert "diff --git a/ignored.txt" not in diff


@pytest.mark.parametrize("path", ["big.log", "folder name/报告.log", "folder b/file.log",
                                 "line\u2028break.log", "line\u0085break.log"])
def test_omitted_untracked_file_keeps_its_exact_path(tmp_path, monkeypatch, path) -> None:
    import cleo.integrations.git as git_module

    _git(tmp_path, "init")
    file = tmp_path / path
    file.parent.mkdir(parents=True, exist_ok=True)
    file.write_text("not included\n", encoding="utf-8")
    monkeypatch.setattr(git_module, "_UNTRACKED_DIFF_BYTES", 1)

    changes = changes_from_diff(read_git_diff(str(tmp_path)))

    assert len(changes) == 1
    assert changes[0]["path"] == path
    assert changes[0]["status"] == "added"
    assert changes[0]["additions"] == changes[0]["deletions"] == 0
    assert "contents not included" in changes[0]["diff"]


def test_untracked_file_limit_keeps_every_file_card(tmp_path) -> None:
    _git(tmp_path, "init")
    paths = [f"new-{index:02}.txt" for index in range(51)]
    for path in paths:
        (tmp_path / path).write_text("new\n", encoding="utf-8")

    changes = changes_from_diff(read_git_diff(str(tmp_path)))

    assert [change["path"] for change in changes] == paths
    assert all(change["status"] == "added" for change in changes)
    assert changes[0]["additions"] == 1
    assert "contents not included" in changes[-1]["diff"]


def test_unreadable_untracked_file_keeps_its_file_card(tmp_path, monkeypatch) -> None:
    from pathlib import Path

    _git(tmp_path, "init")
    file = tmp_path / "unreadable.txt"
    file.write_text("private\n", encoding="utf-8")
    stat = Path.stat

    def unreadable(path, *args, **kwargs):
        if path == file:
            raise PermissionError("test read denied")
        return stat(path, *args, **kwargs)

    monkeypatch.setattr(Path, "stat", unreadable)
    changes = changes_from_diff(read_git_diff(str(tmp_path)))

    assert len(changes) == 1
    assert changes[0]["path"] == "unreadable.txt"
    assert changes[0]["status"] == "added"
    assert "contents not included" in changes[0]["diff"]


def test_turn_checkpoint_undo_preserves_changes_that_existed_before_the_answer(
    tmp_path,
) -> None:
    _git(tmp_path, "init")
    tracked = tmp_path / "tracked.txt"
    tracked.write_text("before\n", encoding="utf-8")
    _git(tmp_path, "add", "tracked.txt")
    _git(
        tmp_path,
        "-c",
        "user.email=test@example.com",
        "-c",
        "user.name=Test User",
        "commit",
        "-m",
        "initial",
    )
    tracked.write_text("user staged\n", encoding="utf-8")
    _git(tmp_path, "add", "tracked.txt")
    tracked.write_text("user unstaged\n", encoding="utf-8")
    existing_untracked = tmp_path / "notes.txt"
    existing_untracked.write_text("user notes\n", encoding="utf-8")
    status_before = _git_output(tmp_path, "status", "--porcelain=v1", "-uall")
    staged_before = _git_output(tmp_path, "diff", "--cached")
    unstaged_before = _git_output(tmp_path, "diff")

    checkpoint = create_git_checkpoint(str(tmp_path), "thread-1")
    assert checkpoint is not None

    tracked.write_text("agent answer\n", encoding="utf-8")
    _git(tmp_path, "add", "tracked.txt")
    existing_untracked.write_text("agent changed notes\n", encoding="utf-8")
    answer_file = tmp_path / "answer.txt"
    answer_file.write_text("agent file\n", encoding="utf-8")
    completed = finalize_git_checkpoint(checkpoint)

    result = undo_git_checkpoint(completed.to_dict())

    assert result.restored_count == 3
    assert tracked.read_text(encoding="utf-8") == "user unstaged\n"
    assert existing_untracked.read_text(encoding="utf-8") == "user notes\n"
    assert not answer_file.exists()
    assert _git_output(tmp_path, "status", "--porcelain=v1", "-uall") == status_before
    assert _git_output(tmp_path, "diff", "--cached") == staged_before
    assert _git_output(tmp_path, "diff") == unstaged_before


def test_turn_checkpoint_diff_contains_only_changes_from_that_turn(tmp_path) -> None:
    _git(tmp_path, "init")
    tracked = tmp_path / "tracked.txt"
    tracked.write_text("committed\n", encoding="utf-8")
    _git(tmp_path, "add", "tracked.txt")
    _git(
        tmp_path,
        "-c",
        "user.email=test@example.com",
        "-c",
        "user.name=Test User",
        "commit",
        "-m",
        "initial",
    )
    tracked.write_text("user change\n", encoding="utf-8")
    checkpoint = create_git_checkpoint(str(tmp_path), "thread-history")
    assert checkpoint is not None

    tracked.write_text("agent change\n", encoding="utf-8")
    (tmp_path / "created.txt").write_text("new file\n", encoding="utf-8")
    completed = finalize_git_checkpoint(checkpoint)

    diff = read_git_checkpoint_diff(completed)

    assert "-user change" in diff
    assert "+agent change" in diff
    assert "created.txt" in diff
    assert "-committed" not in diff


def test_turn_checkpoint_diff_preserves_trailing_spaces(tmp_path) -> None:
    _git(tmp_path, "init")
    tracked = tmp_path / "tracked.txt"
    tracked.write_text("before\n", encoding="utf-8")
    _git(tmp_path, "add", "tracked.txt")
    _git(
        tmp_path,
        "-c",
        "user.email=test@example.com",
        "-c",
        "user.name=Test User",
        "commit",
        "-m",
        "initial",
    )
    checkpoint = create_git_checkpoint(str(tmp_path), "thread-spaces")
    assert checkpoint is not None

    tracked.write_text("after  \n", encoding="utf-8")
    completed = finalize_git_checkpoint(checkpoint)

    assert "+after  " in read_git_checkpoint_diff(completed)


def test_turn_checkpoint_rejects_changes_made_after_the_answer(tmp_path) -> None:
    _git(tmp_path, "init")
    tracked = tmp_path / "tracked.txt"
    tracked.write_text("before\n", encoding="utf-8")
    _git(tmp_path, "add", "tracked.txt")
    _git(
        tmp_path,
        "-c",
        "user.email=test@example.com",
        "-c",
        "user.name=Test User",
        "commit",
        "-m",
        "initial",
    )
    checkpoint = create_git_checkpoint(str(tmp_path), "thread-1")
    assert checkpoint is not None
    tracked.write_text("agent answer\n", encoding="utf-8")
    completed = finalize_git_checkpoint(checkpoint)
    tracked.write_text("user edit after answer\n", encoding="utf-8")

    with pytest.raises(ValueError, match="回答完成后工作区又发生了变化"):
        undo_git_checkpoint(completed)

    assert tracked.read_text(encoding="utf-8") == "user edit after answer\n"


def test_turn_checkpoint_is_unavailable_outside_git(tmp_path) -> None:
    (tmp_path / ".git").mkdir()

    assert create_git_checkpoint(str(tmp_path), "thread-1") is None


def test_automatic_diffs_do_not_run_document_converters(tmp_path):
    from cleo.integrations.git import read_git_checkpoint_diff

    _git(tmp_path, "init")
    _git(tmp_path, "config", "user.email", "test@example.com")
    _git(tmp_path, "config", "user.name", "Test")
    _git(tmp_path, "config", "diff.document.textconv", "false")
    (tmp_path / ".gitattributes").write_text("*.docx diff=document\n")
    document = tmp_path / "sample.docx"
    document.write_bytes(b"before\0")
    _git(tmp_path, "add", ".")
    _git(tmp_path, "commit", "-m", "baseline")
    checkpoint = create_git_checkpoint(str(tmp_path), "turn")
    document.write_bytes(b"after\0")
    checkpoint = finalize_git_checkpoint(checkpoint)
    for diff in (read_git_diff(str(tmp_path)), read_git_checkpoint_diff(checkpoint)):
        assert [item["path"] for item in changes_from_diff(diff)] == ["sample.docx"]
        assert "Binary files" in diff
    # The revert patch is one more automatic diff, and it has to restore the original bytes.
    undo_git_checkpoint(checkpoint)
    assert document.read_bytes() == b"before\0"


def test_undo_restores_line_endings_the_repository_keeps_as_written(tmp_path):
    _git(tmp_path, "init")
    _git(tmp_path, "config", "user.email", "test@example.com")
    _git(tmp_path, "config", "user.name", "Test")
    _git(tmp_path, "config", "core.autocrlf", "false")
    files = {"unix.txt": b"one\ntwo\n", "windows.txt": b"one\r\ntwo\r\n"}
    for name, content in files.items():
        (tmp_path / name).write_bytes(content)
    _git(tmp_path, "add", ".")
    _git(tmp_path, "commit", "-m", "baseline")
    checkpoint = create_git_checkpoint(str(tmp_path), "turn")
    for name, content in files.items():
        (tmp_path / name).write_bytes(content.replace(b"two", b"TWO"))
    undo_git_checkpoint(finalize_git_checkpoint(checkpoint))
    assert {name: (tmp_path / name).read_bytes() for name in files} == files


def _committed_repository(root) -> None:
    _git(root, "init")
    _git(root, "config", "user.email", "test@example.com")
    _git(root, "config", "user.name", "Test")
    (root / "tracked.txt").write_text("committed\n", encoding="utf-8")
    (root / "other.txt").write_text("other\n", encoding="utf-8")
    (root / "folder").mkdir()
    (root / "folder" / "inner.txt").write_text("inner\n", encoding="utf-8")
    (root / ".gitignore").write_text("*.log\n", encoding="utf-8")
    _git(root, "add", ".")
    _git(root, "commit", "-m", "initial")


def _record_git_commands(monkeypatch) -> list[tuple[str, ...]]:
    import cleo.integrations.git as git_module

    commands: list[tuple[str, ...]] = []
    original = git_module._git

    def record(cwd, *args, **kwargs):
        commands.append(args)
        return original(cwd, *args, **kwargs)

    monkeypatch.setattr(git_module, "_git", record)
    return commands


def _used_full_snapshot(commands: list[tuple[str, ...]]) -> bool:
    return any(args[:1] in {("add",), ("write-tree",)} for args in commands)


def test_clean_checkout_reuses_head_tree_and_undo_restores_it_exactly(
    tmp_path, monkeypatch,
) -> None:
    _committed_repository(tmp_path)
    (tmp_path / "debug.log").write_text("ignored\n", encoding="utf-8")
    head_tree = _git_output(tmp_path, "rev-parse", "HEAD^{tree}").strip()
    commands = _record_git_commands(monkeypatch)

    checkpoint = create_git_checkpoint(str(tmp_path), "clean-turn")

    assert checkpoint is not None
    assert not _used_full_snapshot(commands)
    for commit in (checkpoint.before_index, checkpoint.before_worktree):
        assert _git_output(tmp_path, "rev-parse", f"{commit}^{{tree}}").strip() == head_tree
    assert _git_output(
        tmp_path, "rev-parse", f"{checkpoint.before_worktree}^",
    ).strip() == checkpoint.before_index
    assert _git_output(tmp_path, "rev-parse", checkpoint.ref).strip() == checkpoint.before_worktree

    (tmp_path / "tracked.txt").write_text("agent edit\n", encoding="utf-8")
    (tmp_path / "other.txt").write_text("agent staged\n", encoding="utf-8")
    _git(tmp_path, "add", "other.txt")
    (tmp_path / "folder" / "inner.txt").unlink()
    (tmp_path / "created.txt").write_text("agent file\n", encoding="utf-8")
    completed = finalize_git_checkpoint(checkpoint)
    assert git_checkpoint_has_changes(completed.to_dict())

    result = undo_git_checkpoint(completed.to_dict())

    assert result.restored_count == 4
    assert (tmp_path / "tracked.txt").read_text(encoding="utf-8") == "committed\n"
    assert (tmp_path / "other.txt").read_text(encoding="utf-8") == "other\n"
    assert (tmp_path / "folder" / "inner.txt").read_text(encoding="utf-8") == "inner\n"
    assert not (tmp_path / "created.txt").exists()
    assert (tmp_path / "debug.log").read_text(encoding="utf-8") == "ignored\n"
    assert _git_output(tmp_path, "status", "--porcelain=v1", "-uall") == ""
    assert _git_output(tmp_path, "write-tree").strip() == head_tree


def test_turn_without_changes_on_a_clean_checkout_skips_both_full_snapshots(
    tmp_path, monkeypatch,
) -> None:
    _committed_repository(tmp_path)
    commands = _record_git_commands(monkeypatch)

    completed = finalize_git_checkpoint(create_git_checkpoint(str(tmp_path), "idle-turn"))

    assert not _used_full_snapshot(commands)
    assert not git_checkpoint_has_changes(completed.to_dict())


def test_dirty_checkout_keeps_the_full_snapshot_and_undo_restores_index_and_worktree(
    tmp_path, monkeypatch,
) -> None:
    _committed_repository(tmp_path)
    tracked = tmp_path / "tracked.txt"
    tracked.write_text("user staged\n", encoding="utf-8")
    _git(tmp_path, "add", "tracked.txt")
    tracked.write_text("user unstaged\n", encoding="utf-8")
    (tmp_path / "notes.txt").write_text("user notes\n", encoding="utf-8")
    status_before = _git_output(tmp_path, "status", "--porcelain=v1", "-uall")
    staged_before = _git_output(tmp_path, "diff", "--cached")
    unstaged_before = _git_output(tmp_path, "diff")
    commands = _record_git_commands(monkeypatch)

    checkpoint = create_git_checkpoint(str(tmp_path), "dirty-turn")

    assert checkpoint is not None
    assert _used_full_snapshot(commands)
    tracked.write_text("agent answer\n", encoding="utf-8")
    _git(tmp_path, "add", "tracked.txt")
    (tmp_path / "answer.txt").write_text("agent file\n", encoding="utf-8")
    undo_git_checkpoint(finalize_git_checkpoint(checkpoint))

    assert tracked.read_text(encoding="utf-8") == "user unstaged\n"
    assert not (tmp_path / "answer.txt").exists()
    assert _git_output(tmp_path, "status", "--porcelain=v1", "-uall") == status_before
    assert _git_output(tmp_path, "diff", "--cached") == staged_before
    assert _git_output(tmp_path, "diff") == unstaged_before


@pytest.mark.parametrize("flag", ["--skip-worktree", "--assume-unchanged"])
def test_hidden_index_entries_keep_the_full_snapshot(tmp_path, monkeypatch, flag) -> None:
    _committed_repository(tmp_path)
    _git(tmp_path, "update-index", flag, "tracked.txt")
    # Git status does not report this edit, but the full snapshot records it.
    (tmp_path / "tracked.txt").write_text("hidden user edit\n", encoding="utf-8")
    assert _git_output(tmp_path, "status", "--porcelain=v1", "-uall") == ""
    commands = _record_git_commands(monkeypatch)

    checkpoint = create_git_checkpoint(str(tmp_path), "hidden-turn")

    assert checkpoint is not None
    assert _used_full_snapshot(commands)
    assert _git_output(
        tmp_path, "show", f"{checkpoint.before_worktree}:tracked.txt",
    ) == "hidden user edit\n"


def test_sparse_checkout_keeps_the_full_snapshot(tmp_path, monkeypatch) -> None:
    _committed_repository(tmp_path)
    _git(tmp_path, "sparse-checkout", "set", "--no-cone", "/*", "!/folder/")
    commands = _record_git_commands(monkeypatch)

    checkpoint = create_git_checkpoint(str(tmp_path), "sparse-turn")

    assert checkpoint is not None
    assert _used_full_snapshot(commands)


def test_sparse_checkout_setting_alone_keeps_the_full_snapshot(tmp_path, monkeypatch) -> None:
    _committed_repository(tmp_path)
    _git(tmp_path, "sparse-checkout", "set", "--no-cone", "/*")
    assert _git_output(tmp_path, "ls-files", "-v").count("S ") == 0
    commands = _record_git_commands(monkeypatch)

    create_git_checkpoint(str(tmp_path), "sparse-everything-turn")

    assert _used_full_snapshot(commands)


def test_split_index_keeps_the_full_snapshot(tmp_path, monkeypatch) -> None:
    _committed_repository(tmp_path)
    _git(tmp_path, "update-index", "--split-index")
    commands = _record_git_commands(monkeypatch)

    create_git_checkpoint(str(tmp_path), "split-turn")

    assert _used_full_snapshot(commands)
