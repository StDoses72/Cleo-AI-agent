"""Grouped retrieval uses synthetic native homes, never the developer's history."""

import asyncio
import json
from pathlib import Path

import pytest
from fastmcp import Client

from cleo.mcp.memory_server import create_server
from cleo.memory.history_search import _tokens
from cleo.memory.sources import MemorySources
from cleo.routing.scope import parent_binding_path
from cleo.sessions.store import SessionStore


@pytest.fixture
def home(tmp_path, monkeypatch):
    for family, var in (("codex", "CODEX_HOME"), ("claude", "CLAUDE_CONFIG_DIR")):
        monkeypatch.setenv(var, str(tmp_path / family))
    return MemorySources(tmp_path / "memory", index_path=tmp_path / "custom.sqlite3",
                         parent_key="a" * 32)


def write(home, family, sid, texts, cwd="/work"):
    root = Path(home._source(family)["root"])
    directory = "sessions" if family == "codex" else "projects/test"
    path = root / directory / (sid + ".jsonl")
    path.parent.mkdir(parents=True, exist_ok=True)
    records = []
    if family == "codex":
        records = [dict(type="session_meta", payload=dict(id=sid, cwd=cwd)),
                   dict(type="response_item", payload=dict(type="function_call",
                                                           arguments="private hidden"))]
    for i, (role, text) in enumerate(texts):
        if family == "codex":
            records.append(dict(type="response_item", payload=dict(type="message", role=role,
                                                                   content=text, id=f"m{i}")))
        else:
            records.append(dict(type=role, sessionId=sid, cwd=cwd, uuid=f"u{i}", message=dict(
                content=[dict(type="tool_result", content="secret"),
                         dict(type="text", text=text)])))
    path.write_bytes(b"".join(json.dumps(r).encode() + b"\n" for r in records))
    return path


def bind(home, native, title):
    store = SessionStore(home.memory_root, home.index_path)
    store.create_session(session_id="local", provider="codex", space="productivity",
                         project="p", native_session_id=native, owner_type="user")
    store.rename_session("local", title)
    path = parent_binding_path(home.memory_root, home.parent_key)
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text('{"session_id":"local"}')


def test_mcp_retrieves_old_evidence_by_native_binding(home):
    bind(home, "live", "Live title")
    write(home, "codex", "live", [("assistant", "buildx repeated")] * 8)
    path = write(home, "codex", "old", [
        ("assistant", "initial"), ("user", "BuildX demo-app"), ("user", "BuildX demo-app")])
    write(home, "claude", "live", [("user", "buildx old question")])
    before = path.read_bytes()
    server = create_server(str(home.memory_root), str(home.index_path),
                           swarm_parent_key=home.parent_key)

    async def exercise():
        async with Client(server) as client:
            response = await client.call_tool(
                "memory_search_history", dict(query="buildx", keywords=["demo-app", "buildx"]))
            assert _tokens(response.content[0].text) <= 2000
            return response.data

    result = asyncio.run(exercise())
    assert result["current_session"] == "excluded"
    assert result["totals"] == {"exact": 2, "keyword": 0, "conversations": 2}
    assert [m["message_id"] for m in result["exact_matches"]] == ["m1", "u0"]
    msg = result["exact_matches"][0]
    assert (msg["line"], msg["message_index"]) == (4, 2)
    assert json.loads(before[msg["byte_offset"]:].splitlines()[0])["payload"]["id"] == "m1"
    assert path.read_bytes() == before
    assert home.search_history(query="repeated", keywords=[])["status"] == "no_match"
    included = home.search_history(query="repeated", keywords=[], exclude_current_session=False)
    assert included["conversations"][0]["title"] == "Live title"
    assert len(included["exact_matches"]) == 1


def test_independent_conversations_and_no_tool_or_generated_text(home):
    write(home, "codex", "a", [
        ("user", "<system-reminder>secret</system-reminder>\nCleo harness handoff: "
                 "secret\n\nCurrent user request:\n部署 Docker Buildx"),
        ("assistant", "docker 构建 amd64")])
    write(home, "claude", "b", [("user", "docker only"), ("assistant", "amd64 only")])
    write(home, "claude", "c", [
        ("user", "<task-notification><task-id>123</task-id>secret</task-notification>")])
    args = dict(query="docker buildx", keywords=["docker", "Docker", "amd64"])
    result = home.search_history(**args)
    assert result["current_session"] == "unbound"
    assert result["exact_matches"][0]["text"] == "部署 Docker Buildx"
    assert [m["text"] for m in result["keyword_matches"]] == ["docker 构建 amd64"]
    assert {m["session_id"] for m in result["conversations"]} == {"a", "b"}
    assert "only" not in json.dumps(result["conversations"]).replace("reference_only", "")
    assert not any("messages" in item for item in result["conversations"])
    assert home.search_history(keywords=["secret", "private"])["status"] == "no_match"
    assert not home.search_history(**args, role="user")["keyword_matches"]
    assert home.search_history(**args, project_path="/work2")["status"] == "no_match"
    assert home.search_history(**args, source="claude")["totals"]["conversations"] == 1


def test_keyword_page_budget_references_and_stale_cursor(home):
    path = write(home, "codex", "big", [
        ("user", "前" * 700 + "docker 构建 " + str(i) + "后" * 700) for i in range(13)])
    args = dict(keywords=["Docker", "构建"], limit=5)
    cursor = None
    indices = set()
    for _ in range(14):
        page = home.search_history(**args, cursor=cursor)
        assert _tokens(json.dumps(page, ensure_ascii=False, separators=(",", ":"))) <= 2000
        assert 1 <= len(page["keyword_matches"]) <= 5
        for hit in page["keyword_matches"]:
            assert hit["message_index"] not in indices
            indices.add(hit["message_index"])
            assert hit["session_ref"] == page["conversations"][0]["ref"]
            assert hit["truncated"] and _tokens(hit["text"]) <= 200
            assert "docker 构建" in hit["text"]
        cursor = page["next_cursor"]
        if cursor is None:
            break
    assert indices == set(range(1, 14))
    first = home.search_history(**args)
    assert home.search_history(query="other", cursor=first["next_cursor"])["status"] == "stale"
    path.write_bytes(path.read_bytes() + b"{}\n")
    assert home.search_history(**args, cursor=first["next_cursor"])["status"] == "stale"
    with pytest.raises(ValueError):
        home.search_history(token_budget=5001, **args)
    with pytest.raises(ValueError):
        home.search_history(keywords=[])


def test_literal_legacy_and_current_use_same_visible_messages(home, monkeypatch):
    write(home, "claude", "z", [("user", "buildx")])
    monkeypatch.setattr("cleo.memory.history_search.shutil.which", lambda _: None)
    old = home.legacy_search_history("buildx")
    new = home.search_history("buildx")
    assert new["matches"] == old["matches"]
    assert new["exact_matches"][0]["message_id"] == "u0"
    assert not home.memory_root.exists()


def test_original_question_and_reply_outrank_later_restatement(home):
    write(home, "codex", "one", [
        ("user", "Buildx demo-app"),
        ("assistant", "demo-app Docker Buildx answer"),
        ("user", "What did you search for?"),
        ("assistant", "Buildx Docker demo-app repeated discussion"),
    ])
    page = home.search_history(query="buildx", keywords=["demo-app", "docker", "buildx"])
    assert [m["line"] for m in page["exact_matches"]][:2] == [3, 4]


def test_claude_subagent_does_not_pose_as_user(home):
    main = write(home, "claude", "one", [("user", "Need Docker buildx")])
    sub = main.parent / "one/subagents/agent-1.jsonl"
    sub.parent.mkdir(parents=True)
    sub.write_text("\n".join(json.dumps(dict(type=role, sessionId="one", cwd="/work",
                                              message=dict(content=text)))
                              for role, text in [("user", "assignment buildx"),
                                                 ("assistant", "checked buildx")]))
    result = home.search_history(query="buildx", keywords=["buildx"])
    assert len(result["conversations"]) == 1
    assert [m["text"] for m in result["exact_matches"]] == ["Need Docker buildx", "checked buildx"]
    assert result["exact_matches"][1]["file"] == str(sub)
    assert result["exact_matches"][1]["subagent"]


def test_offline_budget_and_token_cap(home, monkeypatch):
    monkeypatch.setattr("cleo.memory.history_search._encoder", lambda: None)
    write(home, "codex", "one", [("user", f"查询 {i}" + "🙂" * 300) for i in range(10)])
    page = home.search_history(query="查询", keywords=["查询"])
    assert page["budget_unit"] == "utf8_bytes"
    assert len(json.dumps(page, separators=(",", ":"), ensure_ascii=False).encode()) <= 2000
    assert page["next_cursor"]
