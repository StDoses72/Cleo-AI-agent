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
    assert [m["text"] for m in result["exact_matches"]] == [
        "BuildX demo-app", "buildx old question"]
    refs = {c["ref"]: c for c in result["conversations"]}
    for ref in refs.values():
        assert set(ref) == {"ref", "source", "file", "matched_messages", "matched_lines"}
    msg = result["exact_matches"][0]
    assert set(msg) == {"session_ref", "line", "role", "text"}
    assert msg["line"] == 4
    assert refs[msg["session_ref"]]["matched_lines"] == [4]
    assert refs[msg["session_ref"]]["file"] == str(path)
    assert json.loads(before.splitlines()[msg["line"] - 1])["payload"]["id"] == "m1"
    assert path.read_bytes() == before
    assert home.search_history(query="repeated", keywords=[])["status"] == "no_match"
    included = home.search_history(query="repeated", keywords=[], exclude_current_session=False)
    assert "title" not in included["conversations"][0]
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
    assert {Path(m["file"]).stem for m in result["conversations"]} == {"a", "b"}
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
    lines = set()
    for _ in range(14):
        page = home.search_history(**args, cursor=cursor)
        assert _tokens(json.dumps(page, ensure_ascii=False, separators=(",", ":"))) <= 2000
        assert 1 <= len(page["keyword_matches"]) <= 5
        for hit in page["keyword_matches"]:
            assert hit["line"] not in lines
            lines.add(hit["line"])
            assert hit["session_ref"] == page["conversations"][0]["ref"]
            assert hit["truncated"] and _tokens(hit["text"]) <= 200
            assert "docker 构建" in hit["text"]
        cursor = page["next_cursor"]
        if cursor is None:
            break
    assert lines == set(range(3, 16))  # Two non-message records precede the messages.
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
    compact = home.search_history("buildx", keywords=[])
    assert "matches" not in compact
    assert new["exact_matches"] == compact["exact_matches"]
    assert "byte_offset" not in compact["exact_matches"][0]
    assert "version" not in compact["conversations"][0]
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


def test_project_directory_only_when_it_explains_a_match(home):
    path = write(home, "codex", "one", [("user", "build image")], cwd="/work/demo")
    args = dict(keywords=["demo", "image"])
    result = home.search_history(**args)
    assert not result["keyword_matches"]
    ref, = result["conversations"]
    assert ref["cwd"] == "/work/demo" and ref["file"] == str(path)
    assert ref["matched_lines"] == [3]
    path_only = home.search_history(query="demo", keywords=[])
    assert path_only["conversations"][0]["cwd"] == "/work/demo"
    write(home, "codex", "one", [("user", "demo build image")], cwd="/work/demo")
    assert "cwd" not in home.search_history(**args)["conversations"][0]


def test_title_and_terms_rank_privately_but_keep_message_time_and_line(home):
    bind(home, "live", "Release checklist")
    path = write(home, "codex", "live", [("user", "docker image")])
    stamp = "2026-12-25T15:42:11.123Z"
    records = [json.loads(line) for line in path.read_bytes().splitlines()]
    records[-1]["timestamp"] = stamp
    path.write_text("".join(json.dumps(row) + "\n" for row in records))
    by_title = home.search_history(query="Release", keywords=[], exclude_current_session=False)
    assert by_title["conversations"][0]["file"] == str(path)
    assert "title" not in by_title["conversations"][0]

    result = home.search_history(keywords=["docker", "image"], exclude_current_session=False)
    ref, = result["conversations"]
    assert set(ref) == {"ref", "source", "file", "matched_messages", "matched_lines"}
    assert ref["matched_lines"] == [3]
    assert result["keyword_matches"] == [
        dict(session_ref=ref["ref"], line=3, role="user", timestamp=stamp, text="docker image")]


def test_secondary_file_keeps_legacy_reader_and_invalidates_cursor(home):
    main = write(home, "claude", "one", [("user", "check buildx")])
    sub = main.parent / "one/subagents/agent-1.jsonl"
    sub.parent.mkdir(parents=True)
    sub.write_text(json.dumps(dict(type="assistant", sessionId="one", cwd="/work",
                                   message=dict(content="checked buildx"))) + "\n")
    result = home.search_history("buildx", limit=1)
    cursor = result["next_cursor"]
    second = home.search_history("buildx", cursor=cursor, limit=1)
    hit, = second["exact_matches"]
    assert hit["file"] == str(sub) and "version" not in hit
    legacy, = second["matches"]
    read = home.read_source(legacy["source"], legacy["entry"], legacy["version"], legacy["offset"])
    assert "checked buildx" in read["content"]
    sub.write_bytes(sub.read_bytes() + b"{}\n")
    assert home.search_history("buildx", cursor=cursor)["status"] == "stale"
    stale = home.read_source(legacy["source"], legacy["entry"], legacy["version"])
    assert stale["status"] == "stale"


@pytest.mark.parametrize("escaped", [False, True])
def test_prefilter_preserves_full_casefold_and_excerpt_position(home, escaped, monkeypatch):
    path = write(home, "codex", "one", [("user", "ß" * 500 + " Straße")])
    if not escaped:
        path.write_bytes(path.read_bytes().replace(b"\\u00df", "ß".encode()))
    args = dict(query="strasse", keywords=[])
    filtered = home.search_history(**args)
    monkeypatch.setattr("cleo.memory.history_search.shutil.which", lambda _: None)
    assert filtered == home.search_history(**args)
    hit, = filtered["exact_matches"]
    assert "Straße" in hit["text"]


def test_cached_continuation_freezes_results_and_releases_on_last_page(home, monkeypatch):
    write(home, "codex", "a", [("user", f"buildx {i}") for i in range(3)])
    args = dict(query="buildx", keywords=[], limit=1)
    first = home.search_history(**args)
    cursor = first["next_cursor"]
    cache = home._history_cache
    assert len(cache._entries) == 1
    first["conversations"][0]["matched_lines"].clear()
    write(home, "claude", "b", [("user", "buildx new")])

    with monkeypatch.context() as patch:
        patch.setattr(home, "_paths", lambda *_: pytest.fail("Rescanned native files"))
        patch.setattr("cleo.memory.history_search._rank", lambda *_: pytest.fail("Re-ranked"))
        second = home.search_history(**args, cursor=cursor)
        assert second["totals"]["exact"] == 3
        assert len(second["conversations"][0]["matched_lines"]) == 3
        assert home.search_history(**args, cursor=cursor) == second
        third = home.search_history(**args, cursor=second["next_cursor"])
        assert not third["next_cursor"]
    assert not cache._entries and cache._timer is None
    assert home.search_history(**args, cursor=cursor)["status"] == "stale"
    fresh = home.search_history(query="buildx", keywords=[], limit=5, token_budget=5000)
    assert fresh["totals"]["exact"] == 4 and not fresh["next_cursor"]
    assert not cache._entries and cache._timer is None


def test_fresh_search_ignores_cache_and_expired_cursor_rebuilds(home, monkeypatch):
    from cleo.memory import history_cache

    now = 0
    monkeypatch.setattr(history_cache, "monotonic", lambda: now)
    write(home, "claude", "one", [("user", f"recall {i}") for i in range(4)])
    args = dict(query="recall", limit=1, keywords=[])
    first = home.search_history(**args)
    cursor = first["next_cursor"]
    now = 119
    second = home.search_history(**args, cursor=cursor)
    now = 121
    with monkeypatch.context() as patch:
        patch.setattr(home, "_paths", lambda *_: pytest.fail("Did not extend TTL"))
        assert home.search_history(**args, cursor=cursor) == second
    now = 242
    calls = []
    paths = home._paths

    def count(*args):
        calls.append(1)
        return paths(*args)

    monkeypatch.setattr(home, "_paths", count)
    assert home.search_history(**args, cursor=cursor) == second
    assert len(calls) == 1
    assert home.search_history(**args) == first
    assert len(calls) == 2
    restarted = MemorySources(home.memory_root, index_path=home.index_path)
    assert restarted.search_history(**args, cursor=cursor) == second
    assert home.search_history(**args, role="assistant", cursor=cursor)["status"] == "stale"


def test_idle_timer_frees_snapshot_without_another_request(home, monkeypatch):
    monkeypatch.setattr("cleo.memory.history_cache.SEARCH_CACHE_TTL", 0.1)
    write(home, "codex", "a", [("user", "one build"), ("user", "two build")])
    page = home.search_history("build", limit=1, keywords=[])
    assert page["next_cursor"]
    cache = home._history_cache
    timer = cache._timer
    if timer:
        timer.join(timeout=3)
    assert not cache._entries and cache._timer is None


def test_cache_lru_byte_cap_and_oversized_fallback(home, monkeypatch):
    from cleo.memory import history_cache

    write(home, "codex", "a", [
        ("user", f"red blue green cyan {i}") for i in range(3)])
    cache = home._history_cache
    args = dict(limit=1, keywords=[])
    red, blue, green = [home.search_history(word, **args)["next_cursor"]
                        for word in ("red", "blue", "green")]
    second = home.search_history("red", **args, cursor=red)
    cyan = home.search_history("cyan", **args)["next_cursor"]
    assert list(cache._entries) == [c.split(".")[0] for c in (green, red, cyan)]
    assert blue.split(".")[0] not in cache._entries

    max_size = max(size for _, size, _ in cache._entries.values())
    monkeypatch.setattr(history_cache, "SEARCH_CACHE_MAX_BYTES", max_size + 256)
    assert home.search_history("red", **args)["next_cursor"] == red
    assert list(cache._entries) == [red.split(".")[0]]
    write(home, "claude", "b", [("assistant", "huge" + "x" * 1000 + str(i)) for i in range(30)])
    big = home.search_history("huge", **args)
    assert big["next_cursor"]
    assert list(cache._entries) == [red.split(".")[0]]
    other = home.search_history("huge", **args, cursor=big["next_cursor"])
    assert other["exact_matches"][0]["line"] != big["exact_matches"][0]["line"]
    assert list(cache._entries) == [red.split(".")[0]]
    assert home.search_history("red", **args, cursor=red) == second


def test_deletion_invalidates_cached_pages_without_leaking_excerpts(home):
    path = write(home, "codex", "a", [("user", "docker one"), ("user", "docker two")])
    args = dict(query="docker", limit=1, keywords=[])
    cursor = home.search_history(**args)["next_cursor"]
    path.unlink()
    result = home.search_history(**args, cursor=cursor)
    assert result["status"] == "stale" and "docker" not in json.dumps(result)
    assert not home._history_cache._entries


def test_partial_results_do_not_seed_cache(home):
    write(home, "codex", "a", [("user", "docker one"), ("user", "docker two")])
    bad = write(home, "codex", "b", [])
    bad.write_bytes(b'[]\n')
    page = home.search_history(query="docker", keywords=[], limit=1)
    assert page["status"] == "partial" and page["next_cursor"]
    assert not home._history_cache._entries


def test_cache_is_per_owner_and_checks_matched_titles(home):
    import gc

    bind(home, "one", "First title")
    write(home, "codex", "one", [("user", f"build {n}") for n in range(3)])
    args = dict(query="build", keywords=[], limit=1, exclude_current_session=False)
    cursor = home.search_history(**args)["next_cursor"]
    other = MemorySources(home.memory_root, index_path=home.index_path)
    assert not other._history_cache._entries
    other.search_history(**args, cursor=cursor)
    cache = other._history_cache
    assert len(cache._entries) == 1
    del other
    gc.collect()
    assert not cache._entries and cache._timer is None
    assert len(home._history_cache._entries) == 1
    SessionStore(home.memory_root, home.index_path).rename_session("local", "Updated title")
    assert home.search_history(**args, cursor=cursor)["status"] == "stale"
    assert not home._history_cache._entries


def test_parallel_readers_use_independent_positions(home, monkeypatch):
    from concurrent.futures import ThreadPoolExecutor

    write(home, "codex", "one", [("user", f"build {n}") for n in range(7)])
    args = dict(query="build", keywords=[], limit=1)
    cursor = home.search_history(**args)["next_cursor"]
    monkeypatch.setattr(home, "_paths", lambda *_: pytest.fail("Re-scanned while cached"))
    with ThreadPoolExecutor(max_workers=4) as pool:
        pages = list(pool.map(lambda _: home.search_history(**args, cursor=cursor), range(8)))
    assert pages[0]["next_cursor"] != cursor and all(p == pages[0] for p in pages)
    assert len(home._history_cache._entries) == 1
