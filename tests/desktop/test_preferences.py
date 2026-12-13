import asyncio
import json

import pytest

from cleo.desktop.preferences import edit_preference
from cleo.desktop.rpc import RpcRegistry
from cleo.memory.reader import preference_context
from cleo.memory.repository import MemoryRepository, digest
from tests.desktop.test_service import _service

SPACE = "productivity"
PROJECT = "letters"
TEXT = "# 用户偏好\r\n- 中文\r\n- 简洁\r\n\r\n## Last Consolidation\r\n- 中文\r\n"


def test_edit_and_remove_refresh_the_memory_ledger_and_next_turn_without_touching_history(tmp_path):
    service = _service(tmp_path)
    repo = MemoryRepository(service.settings.MEMORY_DIR)
    repo.publish(SPACE, PROJECT, "", TEXT, "initial")
    repo.publish("non_productivity", PROJECT, "", TEXT, "chat")
    rpc = RpcRegistry()
    assert rpc.resolve("edit_preference").audience == "renderer"

    async def change(original, replacement):
        await rpc.dispatch(service, "edit_preference", {
            "space": SPACE, "project": PROJECT, "original": original, "replacement": replacement,
        }, None)
        overview = (await service.load_memory())["memoryOverview"]
        return [entry["content"] for entry in overview["entries"] if entry["space"] == SPACE]

    assert asyncio.run(change("中文", "英文")) == ["英文", "简洁"]
    assert repo.read(SPACE, PROJECT) == TEXT.replace("中文", "英文", 1)
    assert asyncio.run(change("英文", None)) == ["简洁"]
    assert repo.read(SPACE, PROJECT) == TEXT.replace("- 中文\r\n", "", 1)
    assert "英文" not in preference_context(repo.root, SPACE, PROJECT)
    assert repo.read("non_productivity", PROJECT) == TEXT
    assert [entry["summary"] for entry in repo.history(SPACE, PROJECT)] == [
        "Remove project preference", "Edit project preference", "initial"]


@pytest.mark.parametrize(("original", "replacement"), [
    ("", "add"), ("stale", "new"), ("中文 ", None), ("中文", ""), ("中文", "  "),
    ("中文", "简洁"), ("中文", "extra\n- second"), ("中文", "extra\u2028- second"),
    ("中文", "## Heading"), ("中文", "x" * 2001), ("中文", False), (None, None),
])
def test_invalid_edits_never_publish(tmp_path, original, replacement):
    repo = MemoryRepository(tmp_path)
    path = repo.path(SPACE, PROJECT)
    path.parent.mkdir(parents=True)
    path.write_text(TEXT, encoding="utf-8", newline="")
    with pytest.raises(ValueError):
        edit_preference(tmp_path, space=SPACE, project=PROJECT, original=original,
                        replacement=replacement)
    assert repo.read(SPACE, PROJECT) == TEXT and not (tmp_path / ".git").exists()


def test_ambiguous_and_hidden_preferences_are_not_editable(tmp_path):
    repo = MemoryRepository(tmp_path)
    path = repo.path(SPACE, PROJECT)
    path.parent.mkdir(parents=True)
    path.write_text("# User Preferences\n- a\n- a\n- b\n- c\n", encoding="utf-8")
    path.with_name(".memory-review.json").write_text(json.dumps({
        "conflicts": [{"hashes": [digest("b"), digest("c")], "question": "Which one?"}],
    }), encoding="utf-8")
    for original in ("a", "b", "c"):
        with pytest.raises(ValueError):
            edit_preference(tmp_path, space=SPACE, project=PROJECT, original=original,
                            replacement=None)
    assert not (tmp_path / ".git").exists()


def test_a_manual_edit_during_publication_wins(tmp_path, monkeypatch):
    repo = MemoryRepository(tmp_path)
    repo.publish(SPACE, PROJECT, "", TEXT, "initial")
    publish = MemoryRepository.publish
    newer = TEXT.replace("简洁", "简明扼要")

    def race(repository, *args):
        repo.path(SPACE, PROJECT).write_text(newer, encoding="utf-8", newline="")
        return publish(repository, *args)

    monkeypatch.setattr(MemoryRepository, "publish", race)
    with pytest.raises(ValueError, match="changed since"):
        edit_preference(tmp_path, space=SPACE, project=PROJECT, original="中文", replacement=None)
    assert repo.read(SPACE, PROJECT) == newer


def test_literal_project_name_cannot_stage_changes_from_another_project(tmp_path):
    repo = MemoryRepository(tmp_path)
    repo.publish(SPACE, "v1", "", TEXT, "initial")
    repo.publish(SPACE, "v[1]", "", TEXT, "initial")
    repo.path(SPACE, "v1").write_text(TEXT + "new", encoding="utf-8")
    edit_preference(tmp_path, space=SPACE, project="v[1]", original="中文", replacement="英文")
    assert len(repo.history(SPACE, "v1")) == 1
    assert repo.read(SPACE, "v[1]") == TEXT.replace("中文", "英文", 1)
