"""Stopping ends output in place, both in the stream and when reading saved turns."""

from cleo.desktop.projection import timeline_from_events


def test_plain_cancel_preserves_partial_output_without_a_notice():
    items = timeline_from_events([
        {"id": "u1", "type": "user_message", "content": "hello"},
        {"id": "a1", "type": "assistant_fragment", "content": "partial"},
        {"id": "c1", "type": "session_cancelled"},
    ])
    assert [item["content"] for item in items] == ["hello", "partial"]


def test_cancel_closes_unfinished_tools_in_place():
    items = timeline_from_events([
        {"id": "u1", "type": "user_message", "content": "hello"},
        {"id": "t1", "type": "tool_call", "data": {"payload": {"id": "call-1", "name": "Bash"}}},
        {"id": "c1", "type": "session_cancelled"},
    ])
    assert [item["type"] for item in items] == ["message", "tool"]
    assert items[1]["status"] != "running"
    assert items[1]["output"]


def test_cancel_and_normal_close_are_quiet_but_real_errors_remain():
    items = timeline_from_events([
        {"id": "u1", "type": "user_message", "content": "hello"},
        {"id": "e1", "type": "error", "content": "Permission denied"},
        {"id": "c1", "type": "session_cancelled", "content": "Stopped by the user"},
        {"id": "s1", "type": "session_closed"},
        {"id": "u2", "type": "user_message", "content": "again"},
        {"id": "s2", "type": "session_failed"},
    ])
    notices = [item for item in items if item["type"] == "notice"]
    assert [item["detail"] for item in notices] == ["Permission denied", "运行结束"]
    assert all(item["runAttention"] for item in notices)
