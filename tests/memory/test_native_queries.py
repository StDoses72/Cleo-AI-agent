"""Cross-harness reads and a desktop restart against isolated native homes."""
import asyncio
import json
from types import SimpleNamespace
from unittest.mock import create_autospec

import pytest

from cleo.desktop.timeline import TimelineIndex
from cleo.harnesses.context import ContextReader, ConversationContext
from cleo.harnesses.models import AgentEvent
from cleo.harnesses.provider import AgentProvider, ProviderSession, ProviderTurn
from cleo.harnesses.service import AgentService
from cleo.integrations.harnesses.acp import AcpProvider
from cleo.memory.sources import MemorySources
from cleo.sessions.store import SessionStore


@pytest.fixture
def homes(tmp_path, monkeypatch):
    for name, env in (("codex", "CODEX_HOME"), ("claude", "CLAUDE_CONFIG_DIR")):
        path = tmp_path / name
        path.mkdir()
        monkeypatch.setenv(env, str(path))
    return tmp_path


def transcript(root, family, prompt, answer):
    if family == "codex":
        path = root / "codex/sessions/2026/12/17/rollout-2026-native1.jsonl"
        events = [{"type": "session_meta", "payload": {"id": "native1", "cwd": str(root)}}]
        for role, text in (("user", prompt), ("assistant", answer)):
            events.append({"type": "response_item", "payload": {
                "type": "message", "role": role, "content": [
                    {"type": "input_text" if role == "user" else "output_text", "text": text}]}})
    else:
        path = root / "claude/projects/demo/native1.jsonl"
        events = [{"type": "user", "cwd": str(root), "message": {"content": prompt}},
                  {"type": "assistant", "message": {"role": "assistant", "content": [
                      {"type": "thinking", "thinking": "private reasoning"},
                      {"type": "text", "text": answer}]}}]
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text("".join(json.dumps(e) + "\n" for e in events), encoding="utf-8")
    return path


def test_discovery_only_then_search_external_files(homes):
    root = homes / "cleo/memory"
    legacy = homes / "cleo/config/memory-sources.json"
    legacy.parent.mkdir(parents=True)
    legacy.write_text('{"disabled_sources":["claude"],"sync_enabled":true}', encoding="utf-8")
    sources = MemorySources(root)
    for name in ("codex", "claude"):
        transcript(homes, name, "选第二套方案", "OK")
    hint = sources.instructions()
    assert "codex" in hint and "claude" in hint and "第二" not in hint
    assert {s["id"] for s in sources.list_sources()["sources"]} == {"claude", "codex"}
    with pytest.raises(ValueError):
        sources.browse_source("cleo")
    first = sources.search_history("第二", limit=1)
    assert first["next_offset"] == 1
    second = sources.search_history("第二", offset=first["next_offset"])
    matches = first["matches"] + second["matches"]
    assert {m["source"] for m in matches} == {"codex", "claude"}
    for m in matches:
        assert m["excerpt"] == "选第二套方案"
        assert sources.read_source(m["source"], m["entry"], m["version"],
                                         m["offset"])["status"] == "ok"
    assert not sources.search_history("第二", project_path=str(homes / "x"))["matches"]
    assert not sources.search_history("private reasoning")["matches"]
    assert not root.exists()


@pytest.mark.parametrize("family", ["codex", "claude"])
def test_restart_move_and_handoff_do_not_materialize_native_history(homes, family):
    root = homes / "cleo/memory"
    prompt = "Review design " * 20 + "request-sentinel"
    reply = "response-sentinel"
    path = transcript(homes, family, prompt, reply)
    original = path.read_bytes()
    store = SessionStore(root)
    provider = create_autospec(AgentProvider, instance=True)
    provider.name = "custom-provider"
    provider.native_history = family
    provider.create_session.return_value = ProviderSession("handle", None if family == "claude"
                                                            else "native1")
    provider.prompt.return_value = ProviderTurn(
        native_session_id="native1", turn_id="t1", status="completed", response=reply,
        events=(AgentEvent(provider=provider.name, type="tool_result", text="tool-sentinel"),))
    service = AgentService(homes, session_store=store)
    service.register(provider)
    result = asyncio.run(service.run(provider.name, prompt))
    provider.prompt.assert_awaited_once_with("handle", prompt, None)
    sid = result.session_id
    reopened = SessionStore(root)
    events = reopened.read_events(sid)
    assert [e["content"] for e in events if e.get("content")] == [prompt, reply]
    reopened.move_session(sid, "moved")
    timeline = TimelineIndex(reopened, reopened.load_manifest(sid))
    assert [i["content"] for i in timeline.page()["items"] if i["type"] == "message"] == [
        prompt, reply]
    assert not timeline.path.exists()
    context = ConversationContext(reopened)
    snapshot = context.prepare(sid, reopened.read_events(sid))
    records = context.load(snapshot.binding)["records"]
    answer = next(record for record in records if record["text"] == reply)
    assert not any(record["type"] == "native_activity" for record in records)
    assert reply in str(ContextReader(reopened, snapshot.binding).read_context(answer["ref"]))
    assert "Omitted text is stored" not in snapshot.text
    for file in root.rglob("*"):
        if file.is_file():
            assert file.name not in {"compact.json", "memory_state.json", "memory.sqlite3"}
            assert b"-sentinel" not in file.read_bytes(), file
    assert original == path.read_bytes()
    path.unlink()
    assert reply not in str(reopened.read_events(sid))
    with pytest.raises(ValueError, match="source changed"):
        context.load(snapshot.binding)


def test_acp_load_replay_is_ephemeral(homes):
    root = homes / "cleo/memory"
    store = SessionStore(root)
    scope = dict(session_id="acp1", space="productivity", project="work")
    store.create_session(**scope, provider="demo", owner_type="agent", native_session_id="ext")
    store.update_manifest("acp1", native_history="acp")
    store.append_events(**scope, events=[
        {"type": "user_message", "actor": "user", "content": "continue"},
        {"type": "assistant_message", "actor": "demo", "content": "reply-sentinel"},
    ])
    reopened = SessionStore(root)
    assert "reply-sentinel" not in str(reopened.read_events("acp1"))
    host = SimpleNamespace(events=[
        AgentEvent(provider="demo", type="provider_event", text=text,
                   data={"provider_event_type": kind})
        for kind, text in [("user_message_chunk", "continue"), ("agent_message_chunk", "reply"),
                           ("agent_message_chunk", "-sentinel")]
    ])
    provider = SimpleNamespace(_sessions={"ext": SimpleNamespace(host=host)})
    reopened.observe_native_replay("acp1", AcpProvider.replayed_messages(provider, "ext"))
    assert [e["content"] for e in reopened.read_events("acp1") if e.get("content")] == [
        "continue", "reply-sentinel"]
    assert "reply-sentinel" not in str(SessionStore(root).read_events("acp1"))


def test_steering_does_not_change_snapshot_after_cancel_and_switch(homes):
    path = transcript(homes, "claude", "review", "after steering")
    store = SessionStore(homes / "cleo/memory")
    scope = dict(session_id="main", space="productivity", project="work")
    store.create_session(**scope, provider="claude", owner_type="user")
    store.update_manifest("main", native_history="claude")
    store.append_events(**scope, events=[
        {"id": "first", "type": "user_message", "actor": "agent", "content": "review"},
        {"id": "steer", "type": "user_message", "actor": "user", "content": "also check",
         "data": {"steer_id": "midturn", "turn_id": "first"}},
        {"type": "assistant_message", "actor": "claude", "content": "after steering",
         "data": {"turn_id": "first"}},
        {"type": "session_completed", "actor": "system", "data": {"turn_id": "first"}},
    ], manifest_updates={"native_session_id": "native1"})
    store.set_status("main", "cancelled")
    context = ConversationContext(store)
    snapshot = context.prepare("main", store.read_events("main"))
    store.update_manifest("main", provider="codex", native_history="codex",
                          native_session_id="new-thread")
    assert "after steering" in str(context.load(snapshot.binding)["records"])
    path.unlink()
    with pytest.raises(ValueError, match="source changed"):
        context.load(snapshot.binding)
