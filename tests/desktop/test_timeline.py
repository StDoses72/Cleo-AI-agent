import json
from pathlib import Path

import pytest

from cleo.desktop.timeline import TimelineIndex
from cleo.sessions.store import SessionStore


def fixture(tmp_path, events):
    store = SessionStore(tmp_path / "memory")
    manifest = store.create_session(
        session_id="history", space="productivity", project="p", provider="codex", owner_type="user"
    )
    store.append_events(session_id="history", space="productivity", project="p", events=events)
    return store, TimelineIndex(store, manifest)


def test_timing_stays_on_reply_when_a_late_steer_receipt_follows_it(tmp_path):
    _, index = fixture(tmp_path, [
        {"id": "u", "type": "user_message", "actor": "user", "content": "goal"},
        {"id": "a", "type": "assistant_message", "actor": "codex", "content": "reply"},
        {"type": "steer", "actor": "user", "data": {"payload": {
            "id": "late", "turnId": "u", "text": "constraint", "status": "received",
        }}},
    ])
    assert index.last_messages(["u"]) == {"u": "a"}


def test_ten_thousand_items_page_both_ways_without_rereading_log(tmp_path, monkeypatch):
    events = [
        {
            "id": f"message-{i}",
            "type": "user_message" if i % 2 == 0 else "assistant_message",
            "actor": "user" if i % 2 == 0 else "codex",
            "content": f"message {i}",
        }
        for i in range(10000)
    ]
    _, index = fixture(tmp_path, events)
    page = index.page()
    assert len(page["items"]) == 80
    assert page["total"] == 10000
    original_open = Path.open

    def guarded(path, *args, **kwargs):
        assert path != index.source, "A page request reread the whole event log"
        return original_open(path, *args, **kwargs)

    monkeypatch.setattr(Path, "open", guarded)
    ids = [i["id"] for i in page["items"]]
    while page["hasBefore"]:
        page = index.page(cursor=page["before"], direction="before")
        ids = [i["id"] for i in page["items"]] + ids
    assert ids == [f"message-{i}" for i in range(10000)]
    ids = [i["id"] for i in page["items"]]
    while page["hasAfter"]:
        page = index.page(cursor=page["after"], direction="after")
        ids += [i["id"] for i in page["items"]]
    assert ids == [f"message-{i}" for i in range(10000)]


def test_a_page_can_start_at_any_position_for_a_dragged_scrollbar(tmp_path):
    events = [
        {
            "id": f"message-{i}",
            "type": "user_message" if i % 2 == 0 else "assistant_message",
            "actor": "user" if i % 2 == 0 else "codex",
            "content": f"message {i}",
        }
        for i in range(1000)
    ]
    _, index = fixture(tmp_path, events)
    page = index.page(direction="after", position=459)
    assert [item["order"] for item in page["items"]] == list(range(460, 540))
    assert page["items"][0]["id"] == "message-459"
    assert page["hasBefore"] and page["hasAfter"] and page["total"] == 1000
    # The page joins up with ordinary cursor paging on both sides.
    before = index.page(cursor=page["before"], direction="before")
    assert before["items"][-1]["order"] == 459
    page = index.page(direction="before", position=41)
    assert [item["order"] for item in page["items"]] == list(range(1, 41))
    assert not page["hasBefore"]
    # Past the end is the end.
    page = index.page(direction="after", position=5000)
    assert page["items"] == [] and not page["hasAfter"]
    for bad in ({"direction": "latest", "position": 3}, {"direction": "after", "position": -1},
                {"direction": "after", "position": True}, {"direction": "after", "position": "3"}):
        with pytest.raises(ValueError):
            index.page(**bad)


def test_a_dragged_scrollbar_page_holds_its_item_past_long_messages_before_it(tmp_path):
    # 400 items; the thumb dropped half way lands on item 197. Items 187 to 196, the ten a page
    # starting ten items above it would open with, are long enough to fill a page's bytes.
    long = {order: "长" * 32768 for order in range(187, 197)}
    events = [
        {
            "id": f"message-{i}",
            "type": "user_message" if i % 2 == 0 else "assistant_message",
            "actor": "user" if i % 2 == 0 else "codex",
            "content": long.get(i + 1, f"message {i}"),
        }
        for i in range(400)
    ]
    _, index = fixture(tmp_path, events)
    # Paging forward from ten items above runs out of bytes before it gets there.
    after = [item["order"] for item in index.page(direction="after", position=186)["items"]]
    assert 197 not in after and after[0] == 187
    page = index.page(direction="around", position=197, lead=10)
    orders = [item["order"] for item in page["items"]]
    assert 197 in orders and orders == list(range(orders[0], orders[-1] + 1))
    # The long items before it get what room is left; the short ones after it fill the page.
    assert 187 not in orders and orders[0] > 187 and orders[-1] > 260
    assert page["hasBefore"] and page["hasAfter"] and page["total"] == 400
    payload = json.dumps(page["items"], ensure_ascii=False).encode()
    assert len(payload) < 600 * 1024
    # It joins up with ordinary paging on both sides.
    before = index.page(cursor=page["before"], direction="before")
    assert before["items"][-1]["order"] == orders[0] - 1
    nxt = index.page(cursor=page["after"], direction="after")
    assert nxt["items"][0]["order"] == orders[-1] + 1
    # The item asked for is in its page however long it is, and at either end.
    assert index.page(direction="around", position=190)["items"][0]["order"] == 190
    first = index.page(direction="around", position=1, lead=10)
    assert first["items"][0]["order"] == 1 and not first["hasBefore"]
    end = index.page(direction="around", position=5000, lead=10)
    assert end["items"][-1]["order"] == 400 and not end["hasAfter"]
    for bad in ({"direction": "around"}, {"direction": "around", "position": 3, "lead": 80},
                {"direction": "around", "position": 3, "lead": -1},
                {"direction": "around", "position": True}):
        with pytest.raises(ValueError):
            index.page(**bad)


def test_tool_updates_and_final_answer_survive_page_boundaries(tmp_path):
    store, index = fixture(
        tmp_path,
        [
            {"id": "u", "type": "user_message", "actor": "user", "content": "work"},
            {"id": "call", "type": "tool_call", "actor": "codex", "data": {"id": "tool"}},
            *[
                {"id": f"t{i}", "type": "thought", "actor": "codex", "content": str(i)}
                for i in range(600)
            ],
        ],
    )
    latest = index.page()
    cursor = latest["items"][-1]["cursor"]
    store.append_events(
        session_id="history",
        space="productivity",
        project="p",
        events=[
            {
                "type": "tool_result",
                "actor": "codex",
                "content": "x" * 50000,
                "data": {"id": "tool", "status": "completed"},
            },
            {"id": "answer", "type": "assistant_message", "actor": "codex", "content": "done"},
        ],
    )
    assert [i["id"] for i in index.page(cursor=cursor, direction="after")["items"]] == ["answer"]
    page = index.page()
    while page["hasBefore"]:
        page = index.page(cursor=page["before"], direction="before")
    tool = next(i for i in page["items"] if i["type"] == "tool")
    assert tool["status"] == "done"
    assert tool["turnHasAnswer"]
    assert len(tool["output"]) == 32768
    assert tool["more"]["output"] == 50000
    assert len(index.content(tool["id"], "output")["text"]) == 16384


def test_empty_history_and_rebuilt_cursor(tmp_path):
    _, index = fixture(tmp_path, [])
    page = index.page()
    assert not page["items"] and not page["hasBefore"] and not page["hasAfter"]
    index.path.unlink()
    with pytest.raises(ValueError, match="历史已变化"):
        index.page(cursor=page["before"], direction="before")


@pytest.mark.parametrize("event_type", ["user_message", "assistant_message", "thought"])
def test_long_body_is_complete_in_history_pages(tmp_path, event_type):
    content = "Long message paragraph.\n\n" * 3000 + "FINAL_TAIL"
    _, index = fixture(tmp_path, [
        {"id": "long", "type": event_type, "actor": "codex", "content": content},
    ])
    item = index.page()["items"][0]
    assert item["content"] == content
    assert "content" not in item.get("more", {})


def test_large_complete_messages_remain_pageable_with_the_byte_budget(tmp_path):
    content = "长" * 200000
    _, index = fixture(tmp_path, [
        {"id": f"large-{i}", "type": "assistant_message", "actor": "codex", "content": content}
        for i in range(3)
    ])
    page = index.page()
    for i in reversed(range(3)):
        assert [item["id"] for item in page["items"]] == [f"large-{i}"]
        assert page["items"][0]["content"] == content
        assert page["hasBefore"] == (i > 0)
        if i:
            page = index.page(cursor=page["before"], direction="before")
    for i in range(1, 3):
        page = index.page(cursor=page["after"], direction="after")
        assert [item["id"] for item in page["items"]] == [f"large-{i}"]
        assert page["items"][0]["content"] == content
        assert page["hasAfter"] == (i < 2)


def test_long_unicode_message_can_be_read_completely_after_reload(tmp_path):
    """Purpose: Prove the history preview never truncates the persisted reply.

    Input: A long Chinese/emoji Markdown message. Output: Exact reconstruction after reopening.
    """
    text = "# STM 作业讲解\n\n" + "事务与并发 🔒\n\n" * 5000 + "完整正文结束"
    store, index = fixture(tmp_path, [
        {"id": "reply", "type": "assistant_message", "actor": "codex", "content": text},
    ])
    preview = index.page()["items"][0]
    assert preview["content"] == text
    assert "content" not in preview.get("more", {})
    reloaded = TimelineIndex(store, store.load_manifest("history"))
    parts, offset = [], 0
    while offset < len(text):
        page = reloaded.content("reply", "content", offset)
        assert page["offset"] == offset and page["next"] > offset
        parts.append(page["text"])
        offset = page["next"]
    assert "".join(parts) == text


@pytest.mark.parametrize("status", ["failed", "cancelled", "completed"])
def test_unanswered_thoughts_remain_visible_after_terminal_status(tmp_path, status):
    _, index = fixture(tmp_path, [
        {"id": "u", "type": "user_message", "actor": "user", "content": "work"},
        {"id": "t", "type": "thought", "actor": "codex", "content": "Still investigating"},
        {"type": "assistant_fragment", "actor": "codex", "content": " \n",
         "data": {"timeline_id": "u:answer"}},
        {"type": f"session_{status}", "actor": "system"},
    ])
    thought = next(item for item in index.page()["items"] if item["type"] == "thought")
    assert thought["content"] == "Still investigating"
    assert not thought["turnHasAnswer"]


def test_corrupt_derived_index_rebuilds_without_changing_history(tmp_path):
    _, index = fixture(
        tmp_path,
        [
            {"id": "user", "type": "user_message", "actor": "user", "content": "preserve"},
        ],
    )
    before = index.source.read_bytes()
    index.path.write_bytes(b"broken derived cache")
    assert index.page()["items"][0]["content"] == "preserve"
    assert index.source.read_bytes() == before


def test_live_append_reads_only_new_bytes_even_in_one_long_turn(tmp_path, monkeypatch):
    store, index = fixture(
        tmp_path,
        [
            {"id": "u", "type": "user_message", "actor": "user", "content": "work"},
            *[
                {"id": f"t{i}", "type": "thought", "actor": "codex", "content": str(i)}
                for i in range(1000)
            ],
        ],
    )
    first = index.page()
    previous_size = index.source.stat().st_size
    store.append_events(
        session_id="history",
        space="productivity",
        project="p",
        events=[
            {
                "type": "assistant_fragment",
                "actor": "codex",
                "content": "first",
                "data": {"timeline_id": "u:answer"},
            },
            {"id": "u:answer", "type": "assistant_message", "actor": "codex", "content": "final"},
        ],
    )
    original_open = Path.open
    seeks = []

    class Reader:
        def __init__(self, stream):
            self.stream = stream

        def __enter__(self):
            return self

        def __exit__(self, *args):
            self.stream.close()

        def seek(self, offset):
            seeks.append(offset)
            assert offset == previous_size
            return self.stream.seek(offset)

        def __getattr__(self, name):
            return getattr(self.stream, name)

    def open_log(path, *args, **kwargs):
        stream = original_open(path, *args, **kwargs)
        return Reader(stream) if path == index.source else stream

    monkeypatch.setattr(Path, "open", open_log)
    page = index.page(cursor=first["after"], direction="after")
    assert seeks == [previous_size]
    assert len(page["items"]) == 1
    assert page["items"][0]["content"] == "final"
    assert page["total"] == first["total"] + 1


def test_cancel_and_idle_close_do_not_reappear_after_reloading_history(tmp_path):
    store, index = fixture(tmp_path, [
        {"id": "u", "type": "user_message", "actor": "user", "content": "work"},
        {"id": "a", "type": "assistant_message", "actor": "codex", "content": "part"},
        {"type": "session_cancelled", "actor": "system"},
        *[{"type": "session_closed", "actor": "system"} for _ in range(5)],
    ])
    assert index.page()["total"] == 2
    loaded = TimelineIndex(store, store.load_manifest("history"))
    assert [i["content"] for i in loaded.page()["items"]] == ["work", "part"]
