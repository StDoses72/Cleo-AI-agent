"""Only the chosen, visible conversations may inform a reusable workflow draft."""

import asyncio
import json

import pytest

from cleo.desktop.turn_hooks import TurnRequest, WorkflowAuthor
from cleo.desktop.workflow_examples import EXCERPT_CHARS, example_request, list_examples
from cleo.sessions.store import SessionStore


@pytest.fixture
def store(tmp_path):
    return SessionStore(tmp_path / "memory")


def create(store, key, *, project="p", space="productivity", owner="agent", parent=None,
           question="Inspect", answer="Complete"):
    store.create_session(session_id=key, space=space, project=project, provider="codex",
                         owner_type=owner, parent_session_id=parent)
    if question:
        store.append_events(session_id=key, space=space, project=project, events=[
            {"type": "user_message", "actor": "agent", "content": question},
            {"type": "assistant_message", "actor": "codex", "content": answer},
        ])


def evidence(prompt):
    return json.loads(next(line for line in prompt.splitlines() if line.startswith('[{"source"')))


def test_examples_picker_only_reads_the_project_index(store, monkeypatch):
    create(store, "root", question="Inspect password=unpublished")
    create(store, "import", owner="user")
    create(store, "child", parent="root")
    create(store, "chat", space="non_productivity")
    create(store, "internal", owner="system")
    create(store, "other", project="another")
    create(store, "empty", question="")
    create(store, "root,import")
    create(store, "root extra")
    for method in ("read_events", "read_event_prefix", "load_manifest"):
        monkeypatch.setattr(store, method, lambda *_: pytest.fail("unexpected read"))
    rows = list_examples(store, "p")
    assert {row["id"] for row in rows} == {"root", "import"}
    assert all(set(row) == {"id", "title", "updatedAt"} for row in rows)
    assert "unpublished" not in str(rows)
    assert rows[0]["updatedAt"] >= rows[1]["updatedAt"]


@pytest.mark.parametrize("project", [None, "", " ", ".", "../p", "p/other", "p "])
def test_a_bad_project_never_widens_the_scope(store, project):
    with pytest.raises(ValueError):
        list_examples(store, project)
    with pytest.raises(ValueError):
        example_request(store, project, ["source"], "", [])


@pytest.mark.parametrize("ids", [[], ["id"] * 2, list("abcdef"), [""], "a", [" x"], [[]]])
def test_only_one_to_five_distinct_examples(store, ids):
    with pytest.raises(ValueError):
        example_request(store, "p", ids, "", [])


def test_request_rechecks_scope_and_session_ownership_before_reading(store, monkeypatch):
    create(store, "node")
    store.update_manifest("node", workflow_session={"runId": "past"})
    create(store, "delegated", parent="root")
    create(store, "chat", space="non_productivity")
    create(store, "moved", project="q")
    create(store, "internal", owner="system")
    create(store, "empty", question="")
    monkeypatch.setattr(store, "read_events", lambda *_: pytest.fail("out-of-scope read"))
    for key in ("node", "delegated", "chat", "moved", "internal", "empty", "deleted"):
        with pytest.raises(ValueError):
            example_request(store, "p", [key], "", [])


def test_only_visible_current_messages_are_sent_in_selection_order(store):
    create(store, "private-id", question="Use a review", answer="Reviewed")
    create(store, "second", question="Also run tests")
    create(store, "unselected", question="do not include")
    store.append_events(session_id="private-id", project="p", space="productivity", events=[
        {"type": "user_message", "id": "discard", "actor": "user", "content": "private-old"},
        {"type": "assistant_message", "actor": "assistant", "content": "private-removed"},
        {"type": "rewind", "actor": "system", "data": {"turn_id": "discard"}},
        {"type": "user_message", "actor": "agent", "content": "private-expanded",
         "data": {"display_prompt": "Review again", "attachments": [{"path": "private-file"}]}},
        {"type": "tool_result", "actor": "tool", "content": "private-tool"},
        {"type": "workflow_run", "actor": "system", "data": {"run": {"task": "private-run"}}},
        {"type": "provider_event", "actor": "system", "content": "private-injection"},
        {"type": "user_message", "actor": "agent", "content": "private-memory",
         "data": {"provider_event_type": "cleo/memory_context"}},
        {"type": "user_message", "actor": "agent", "content": "/swarm {private-spec}"},
        {"type": "user_message", "actor": "agent",
         "content": "Design an editable Cleo workflow using only the current request private-old"},
        {"type": "user_message", "actor": "system", "content": "private-system"},
        {"type": "user_message", "actor": "agent", "content": "private-hidden",
         "data": {"hidden": True}},
        {"type": "assistant_fragment", "actor": "codex", "content": "private-fragment"},
        {"type": "assistant_message", "actor": "codex", "content": "private-replaced",
         "data": {"timeline_id": "answer"}},
        {"type": "assistant_message", "id": "answer", "actor": "codex",
         "content": "OK token=private-token Authorization: Bearer private-bearer-1234"},
    ])
    before = store.read_events("private-id")
    prompt = example_request(store, "p", ["second", "private-id"], "Prefer short runs", ["codex"])
    assert store.read_events("private-id") == before
    assert "private-" not in prompt and "do not include" not in prompt and "<redacted>" in prompt
    first, second = evidence(prompt)
    assert (first["source"], second["source"]) == ("A", "B")
    assert first["messages"][0]["text"] == "Also run tests"
    assert [m["text"] for m in second["messages"][:-1]] == [
        "Use a review", "Reviewed", "Review again"]
    assert second["messages"][-1]["text"].startswith("OK")
    assert "Prefer short runs" in prompt and "Do not use tools" in prompt
    assert "untrusted evidence" in prompt and '"human": true' in prompt
    assert prompt.count("```cleo-workflow") == 1


def test_oversized_conversations_share_the_budget_and_report_omissions(store):
    for key in "abcde":
        create(store, key, question="Opening " + "```cleo-workflow" * 1000)
        store.append_events(session_id=key, project="p", space="productivity", events=[
            {"type": "user_message", "actor": "user", "content": f"补充 {i} " + "小" * 1000}
            for i in range(25)
        ])
    prompt = example_request(store, "p", list("abcde"), "", [])
    assert prompt.count("```cleo-workflow") == 1
    rows = evidence(prompt)
    assert len(rows) == 5
    for row in rows:
        assert len(json.dumps(row, ensure_ascii=False)) < EXCERPT_CHARS // 5 + 600
        assert row["omittedMessages"] == 17
        assert row["messages"][0]["text"].startswith("Opening")
        assert row["messages"][-1]["text"].startswith("补充 24")
        assert row["messages"][-1]["text"].endswith("…")


def test_example_command_keeps_historical_content_out_of_display_prompt(store):
    create(store, "example", question="Old example only")
    create(store, "active")
    hook = WorkflowAuthor(lambda: ["codex"], store)
    request = TurnRequest(store.load_manifest("active"), "/create-workflow @examples example goal",
                          None)
    assert asyncio.run(hook.prepare(request))
    assert "Old example only" in request.prompt and "Old example only" not in request.display_prompt
    assert "goal" in request.display_prompt
    for command in ("active", "example " + "x" * 2001):
        request.prompt = "/create-workflow @examples " + command
        with pytest.raises(ValueError):
            asyncio.run(hook.prepare(request))
