"""What a Codex turn shows while it streams, frame by frame, against what it saves (#278).

Each test runs the real ``DesktopService`` and ``AgentAdapter`` over a Codex provider that replays
app-server notifications through ``CodexProvider``'s own conversion, in the order given. Every
live item the desktop is sent is one frame; the saved history is read when the turn has ended.
"""

import asyncio
from itertools import pairwise

import pytest

from cleo.harnesses.models import emit_event
from cleo.harnesses.provider import ProviderTurn
from tests.desktop.test_native_handoff import CleoCodex, NativeCodex, _task
from tests.desktop.test_service import _service


@pytest.fixture(autouse=True)
def _no_git(monkeypatch):
    monkeypatch.setattr("cleo.desktop.service.create_git_checkpoint", lambda *_a: None)
    monkeypatch.setattr("cleo.desktop.service.read_git_diff", lambda _cwd: None)


def started(item_id, phase):
    return "item/started", {"item": {"type": "agentMessage", "id": item_id, "phase": phase,
                                     "text": ""}}


def delta(item_id, text):
    return "item/agentMessage/delta", {"itemId": item_id, "delta": text}


def completed(item_id, phase, text):
    return "item/completed", {"item": {"type": "agentMessage", "id": item_id, "phase": phase,
                                       "text": text}}


def command(item_id, done=False):
    item = {"type": "commandExecution", "id": item_id, "command": f"run {item_id}"}
    if done:
        item.update(status="completed", aggregatedOutput="ok", exitCode=0)
    return ("item/completed" if done else "item/started"), {"item": item}


class StreamingCodex(CleoCodex):
    """``CleoCodex`` whose turn sends ``script`` as the app-server would."""

    def __init__(self, world, script):
        super().__init__(world)
        self.script = script

    async def prompt(self, session_id, prompt, on_event=None):
        tag, self.tags[session_id] = self.tags.get(session_id), None
        turn = self.world.run("cleo", prompt, tag)
        # As CodexProvider.prompt: a delta carries the phase its message started with, and the
        # reply is the text of the final answer.
        phases, response = {}, None
        for method, data in self.script:
            data = dict(data)
            item = data.get("item") or {}
            if item.get("type") == "agentMessage":
                phases[item["id"]] = item.get("phase") or ""
                if method == "item/completed" and item.get("phase") in {None, "final_answer"}:
                    response = item["text"]
            if method == "item/agentMessage/delta":
                data["phase"] = phases.get(data["itemId"], "")
            event = self._turns._event_from_notification(method, data)
            if event is not None:
                await emit_event(on_event, event)
        return ProviderTurn(native_session_id=session_id, turn_id=turn["id"], status="completed",
                            response=response, error=None, events=())


def _turn(tmp_path, script, *, long_history=False):
    """Run one turn. Output: the frames (id, type, text or status) and the saved items."""
    async def scenario():
        from cleo.harnesses import AgentAdapter

        if long_history:
            service, manifest, _, _ = _long_session(tmp_path)
            task = manifest["id"]
            latest = await service.load_timeline(thread_id=task)
            previous = await service.load_timeline(
                thread_id=task, direction="before", cursor=latest["before"],
            )
        else:
            service = _service(tmp_path)
            task = _task(service, tmp_path)
        adapter = AgentAdapter(service.settings.active_directory_profile.root_path,
                               session_store=service.store)
        adapter.register(StreamingCodex(NativeCodex(), script))
        service._adapter_instance = adapter
        sent = []
        pages = []

        async def emit(event):
            sent.append(event)
            if long_history and event["type"] == "upsert-item":
                assert event["item"]["epoch"] == latest["epoch"]
                if event["item"]["type"] == "tool" and not pages:
                    assert service._runs.is_running(task)
                    pages.append(await service.load_timeline(
                        thread_id=task, direction="before", cursor=latest["before"],
                    ))

        await service.stream_turn(thread_id=task, prompt="go", attachments=[], emit=emit)
        if long_history:
            assert len(pages) == 1 and not pages[0].get("reset")
            assert pages[0]["items"] == previous["items"]
        turn = next(event["item"]["id"] for event in sent if event["type"] == "turn-started")
        frames = [
            (item["id"].removeprefix(f"{turn}:"), item["type"],
             item["content"] if "content" in item else item["status"])
            for item in (event["item"] for event in sent if event["type"] == "upsert-item")
        ]
        thread = await service.load_thread(thread_id=task)
        saved = [
            (item["id"].removeprefix(f"{turn}:"), item["type"],
             item["content"] if "content" in item else item["status"])
            for item in thread["items"] if item["id"] != turn
            and (not long_history or item["turnId"] == turn)
        ]
        return frames, saved

    return asyncio.run(scenario())


def _last(frames):
    """The last frame of each item, in the order the items first appeared."""
    return list({frame[0]: frame for frame in frames}.values())


def test_interleaved_codex_messages_each_show_their_own_text(tmp_path):
    """A commentary and the final answer whose deltas alternate: the answer never shows the
    commentary's text ahead of its own, and every frame is a prefix of what is saved."""
    frames, saved = _turn(tmp_path, [
        started("a", "commentary"), delta("a", "Checking "),
        started("b", "final_answer"), delta("b", "Done"),
        delta("a", "files"), completed("a", "commentary", "Checking files"),
        delta("b", "."), completed("b", "final_answer", "Done."),
    ])
    assert frames == [
        ("thought:a", "thought", "Checking "),
        ("answer", "message", "Done"),
        ("thought:a", "thought", "Checking files"),
        ("thought:a", "thought", "Checking files"),
        ("answer", "message", "Done."),
        ("answer", "message", "Done."),
    ]
    assert saved == _last(frames) == [
        ("thought:a", "thought", "Checking files"), ("answer", "message", "Done."),
    ]


def test_serial_codex_messages_show_the_same_as_interleaved_ones(tmp_path):
    """The control: the commentary is complete before the answer starts."""
    frames, saved = _turn(tmp_path, [
        started("a", "commentary"), delta("a", "Checking "), delta("a", "files"),
        completed("a", "commentary", "Checking files"),
        started("b", "final_answer"), delta("b", "Done"), delta("b", "."),
        completed("b", "final_answer", "Done."),
    ])
    assert frames == [
        ("thought:a", "thought", "Checking "),
        ("thought:a", "thought", "Checking files"),
        ("thought:a", "thought", "Checking files"),
        ("answer", "message", "Done"),
        ("answer", "message", "Done."),
        ("answer", "message", "Done."),
    ]
    assert saved == _last(frames)


def test_a_tool_call_between_interleaved_messages_keeps_every_text_apart(tmp_path):
    frames, saved = _turn(tmp_path, [
        started("a", "commentary"), delta("a", "Reading "),
        command("c"),
        started("b", "final_answer"), delta("b", "All "),
        delta("a", "the log"), command("c", done=True),
        delta("b", "good"), completed("a", "commentary", "Reading the log"),
        completed("b", "final_answer", "All good"),
    ])
    assert frames == [
        ("thought:a", "thought", "Reading "),
        ("tool:c", "tool", "running"),
        ("answer", "message", "All "),
        ("thought:a", "thought", "Reading the log"),
        ("tool:c", "tool", "done"),
        ("answer", "message", "All good"),
        ("thought:a", "thought", "Reading the log"),
        ("answer", "message", "All good"),
    ]
    assert saved == _last(frames) == [
        ("thought:a", "thought", "Reading the log"), ("tool:c", "tool", "done"),
        ("answer", "message", "All good"),
    ]


def test_a_partial_answer_never_mixes_into_the_final_answer(tmp_path):
    """Both are shown as the turn's answer. Their texts stay apart, and once the final answer has
    begun, a partial answer that is still arriving does not take its place."""
    frames, saved = _turn(tmp_path, [
        started("p", "partial_answer"), delta("p", "So far: "),
        started("f", "final_answer"), delta("f", "The "),
        delta("p", "two files"), completed("p", "partial_answer", "So far: two files"),
        delta("f", "result"), completed("f", "final_answer", "The result"),
    ])
    assert frames == [
        ("answer", "message", "So far: "),
        ("answer", "message", "The "),
        ("answer", "message", "The result"),
        ("answer", "message", "The result"),
    ]
    assert saved == _last(frames) == [("answer", "message", "The result")]


def test_a_partial_answer_shows_until_the_final_answer_begins(tmp_path):
    """The serial control: a finished partial answer is replaced by the final one, as before."""
    frames, saved = _turn(tmp_path, [
        started("p", "partial_answer"), delta("p", "So far: "), delta("p", "two files"),
        completed("p", "partial_answer", "So far: two files"),
        started("f", "final_answer"), delta("f", "The "), delta("f", "result"),
        completed("f", "final_answer", "The result"),
    ])
    assert frames == [
        ("answer", "message", "So far: "),
        ("answer", "message", "So far: two files"),
        ("answer", "message", "So far: two files"),
        ("answer", "message", "The "),
        ("answer", "message", "The result"),
        ("answer", "message", "The result"),
    ]
    assert saved == _last(frames)


@pytest.mark.parametrize("family", ["codex", "claude"])
def test_native_positions_survive_eviction_and_expire_on_rewind(tmp_path, family):
    from cleo.desktop.timeline import TimelineIndex
    from tests.desktop.test_rewind import answer, user

    service = _service(tmp_path)
    task = _task(service, tmp_path, provider=family)
    store = service.store
    manifest = store.update_manifest(task, native_history=family)

    def append(events):
        store.append_events(space="productivity", project="workspace", session_id=task,
                            events=events)

    append([user("old", "early call"),
            {"type": "tool_call", "actor": family, "data": {"id": "early"}},
            *(user(f"old{i}", "earlier") for i in range(90)),
            user("q1", "first"),
            {"type": "tool_call", "actor": family, "data": {"id": "run"}},
            answer("q1", "one")])
    index = TimelineIndex(store, manifest)
    first = index.page()
    assert len(first["items"]) == 80 and first["hasBefore"]
    append([user("q2", "second"), answer("q2", "two")])
    assert [i["id"] for i in index.page(direction="after", cursor=first["after"])["items"]] == [
        "q2", "q2:answer",
    ]
    state = {}

    def live():
        from types import SimpleNamespace

        projected = {"type": "upsert-item", "item": {"id": "q2:answer"}}
        asyncio.run(service._place_live_item(
            manifest, state, SimpleNamespace(data={"turn_id": "q2"}), projected,
        ))
        return projected["item"]

    old = live()
    append([{"type": "status", "actor": family} for _ in range(2050)])
    latest = TimelineIndex(store, manifest).page()
    # Both tools lost their bodies, but still count towards all page and seek boundaries.
    assert latest["total"] == first["total"] + 2
    assert latest["items"][-1]["order"] == old["order"]
    assert latest["revision"].rsplit(":", 1)[0] == first["revision"].rsplit(":", 1)[0]
    assert latest["epoch"] == first["epoch"]
    assert [i["id"] for i in latest["items"][-5:]] == [
        "q1", "q1:tool-run", "q1:answer", "q2", "q2:answer",
    ]
    assert live()["cursor"] == latest["after"]
    older = index.page(direction="before", cursor=latest["before"])
    rows = older["items"] + latest["items"]
    assert [i["id"] for i in rows] == [
        "old", "old:tool-early", *(f"old{i}" for i in range(90)),
        "q1", "q1:tool-run", "q1:answer", "q2", "q2:answer",
    ]
    assert [i["order"] for i in rows] == list(range(1, latest["total"] + 1))
    assert [i["id"] for i in rows if i.get("unavailable")] == ["old:tool-early", "q1:tool-run"]
    assert index.page(direction="after", cursor=older["after"]) == latest
    around = index.page(direction="around", position=94, lead=2, limit=4)
    assert around["items"] == rows[91:95]
    assert around["hasBefore"] and around["hasAfter"]

    from tests.desktop.test_rewind import rewind

    append([rewind("q2"), user("q3", "replacement"), answer("q3", "three")])
    replacement = index.page()
    assert replacement["epoch"] != latest["epoch"]
    assert replacement["revision"].rsplit(":", 1)[0] != first["revision"].rsplit(":", 1)[0]
    assert replacement["total"] == latest["total"]
    assert "cursor" not in live()
    for direction in ("before", "after"):
        with pytest.raises(ValueError):
            index.page(direction=direction, cursor=first[direction])
        refreshed = asyncio.run(service.load_timeline(
            thread_id=task, direction=direction, cursor=first[direction],
        ))
        assert refreshed["reset"] is True
        assert refreshed["items"] == replacement["items"]


def test_location_miss_does_not_hide_later_save(tmp_path):
    from types import SimpleNamespace

    from tests.desktop.test_rewind import user

    service = _service(tmp_path)
    task = _task(service, tmp_path)
    manifest = service.store.load_manifest(task)
    state = {}
    event = SimpleNamespace(data={"turn_id": "q"})
    projected = {"type": "turn-started", "item": {"id": "q"}}
    asyncio.run(service._place_live_item(manifest, state, event, projected))
    assert "order" not in projected["item"]
    service.store.append_events(space="productivity", project="workspace", session_id=task,
                                events=[user("q", "hello")])
    asyncio.run(service._place_live_item(manifest, state, event, projected))
    assert projected["item"]["order"] == 1


def test_timeline_debug_omits_text(tmp_path, monkeypatch, capsys):
    import json

    script = [started("a", "final_answer"), delta("a", "PRIVATE"),
              completed("a", "final_answer", "PRIVATE")]
    monkeypatch.delenv("CLEO_DESKTOP_DEBUG", raising=False)
    (tmp_path / "off").mkdir()
    (tmp_path / "on").mkdir()
    _turn(tmp_path / "off", script)
    assert "timeline " not in capsys.readouterr().err
    monkeypatch.setenv("CLEO_DESKTOP_DEBUG", "timeline")
    _turn(tmp_path / "on", script)
    trace = capsys.readouterr().err
    assert "PRIVATE" not in trace
    frames = [json.loads(line.split("timeline ", 1)[1]) for line in trace.splitlines()
              if "timeline " in line]
    agent = [frame for frame in frames if frame["itemId"] == "a"]
    assert [frame["method"] for frame in agent] == [method for method, _ in script]
    assert [frame["arrival"] for frame in agent] == list(range(
        agent[0]["arrival"], agent[0]["arrival"] + 3,
    ))
    assert agent[1]["phase"] == "final_answer"
    assert agent[1]["id"] == agent[1]["turnId"] + ":answer"
    assert agent[1]["order"] == 2


def _track_locations(monkeypatch):
    from cleo.desktop.timeline import TimelineIndex

    calls = []
    locate = TimelineIndex.location_for

    def counted(index, item_id):
        result = locate(index, item_id)
        calls.append((item_id, result is not None))
        return result

    monkeypatch.setattr(TimelineIndex, "location_for", counted)
    return calls


@pytest.mark.parametrize("long_history", [False, True])
def test_stream_looks_up_each_saved_item_once(tmp_path, monkeypatch, long_history):
    calls = _track_locations(monkeypatch)
    frames, saved = _turn(tmp_path, [
        started("a", "commentary"), *(delta("a", "x") for _ in range(100)),
        completed("a", "commentary", "x" * 100), command("c1"), command("c1", True),
        started("b", "final_answer"), *(delta("b", "y") for _ in range(100)),
        completed("b", "final_answer", "y" * 100),
    ], long_history=long_history)
    assert len(frames) == 204
    assert _last(frames) == saved
    assert len(calls) == len(set(calls)) == 4  # User, commentary, tool and answer.
    assert all(hit for _, hit in calls)


def _long_session(tmp_path):
    from tests.desktop.test_rewind import answer, user

    service = _service(tmp_path)
    task = _task(service, tmp_path)
    manifest = service.store.update_manifest(task, native_history="codex")

    def append(events):
        service.store.append_events(space="productivity", project="workspace", session_id=task,
                                    events=events)

    def call(turn, number):
        return [{"type": "tool_call", "actor": "codex", "data": {"id": f"{turn}-{number}"}},
                {"type": "status", "actor": "codex"}]

    for i in range(60):
        turn = f"q{i}"
        append([user(turn, "ask"), *(e for k in range(40) for e in call(turn, k)),
                answer(turn, "done")])
    return service, manifest, append, call


def test_native_eviction_preserves_every_epoch_and_both_page_edges(tmp_path):
    from cleo.desktop.timeline import TimelineIndex
    from tests.desktop.test_rewind import user

    service, manifest, append, call = _long_session(tmp_path)
    index = TimelineIndex(service.store, manifest)
    first = index.page()
    previous = index.page(direction="before", cursor=first["before"])
    assert first["total"] > 1000
    append([user("last", "ask")])
    epochs = [first["epoch"]]
    for k in range(40):
        append(call("last", k))
        epochs.append(TimelineIndex(service.store, manifest).page()["epoch"])
    older = asyncio.run(service.load_timeline(
        thread_id=manifest["id"], direction="before", cursor=first["before"],
    ))
    assert sum(a != b for a, b in pairwise(epochs)) == 0
    assert not older.get("reset") and older["hasAfter"] and older["hasBefore"]
    assert older["items"] == previous["items"]
    newer = index.page(direction="after", cursor=first["after"])
    assert newer["total"] == first["total"] + 41
    assert [row["id"] for row in newer["items"]] == [
        "last", *(f"last:tool-last-{k}" for k in range(40)),
    ]
    assert newer["hasBefore"] and not newer["hasAfter"]


def test_one_unsaved_item_amid_evictions_has_bounded_lookups(tmp_path, monkeypatch):
    from types import SimpleNamespace

    from tests.desktop.test_rewind import user

    service, manifest, append, call = _long_session(tmp_path)
    append([user("last", "ask")])
    calls = _track_locations(monkeypatch)
    state = {}
    event = SimpleNamespace(data={"turn_id": "last"})

    async def place():
        frame = {"type": "upsert-item", "item": {"id": "last:answer"}}
        await service._place_live_item(manifest, state, event, frame)
        return frame["item"]

    async def stream():
        for k in range(40):
            append(call("last", k))
            for _ in range(5):
                assert "order" not in await place()
        assert calls == [("last:answer", False)]
        append([{"type": "assistant_fragment", "actor": "codex", "content": "first",
                 "data": {"timeline_id": "last:answer"}}])
        saved = await place()
        assert saved["order"] > 1000
        assert await place() == saved
        assert calls == [("last:answer", False), ("last:answer", True)]

    asyncio.run(stream())


def test_evicted_call_and_fragment_keep_their_slots_for_late_updates(tmp_path):
    from cleo.desktop.timeline import TimelineIndex
    from tests.desktop.test_rewind import answer, user

    service = _service(tmp_path)
    task = _task(service, tmp_path)
    manifest = service.store.update_manifest(task, native_history="codex")

    def append(events):
        service.store.append_events(space="productivity", project="workspace", session_id=task,
                                    events=events)

    append([user("q", "hello"),
            {"type": "assistant_fragment", "actor": "codex", "content": "first",
             "data": {"timeline_id": "q:answer"}},
            {"type": "tool_call", "actor": "codex",
             "data": {"id": "run", "command": "private", "timeline_id": "q:tool:run"}},
            {"type": "tool_call", "actor": "codex", "data": {"id": "other"}}])
    index = TimelineIndex(service.store, manifest)
    first = index.page()
    append([{"type": "status", "actor": "codex"} for _ in range(2048)])
    empty = index.page()
    assert [row["type"] for row in empty["items"]] == ["message", "notice", "notice", "notice"]
    assert "private" not in str(empty) and "first" not in str(empty)
    append([{"type": "tool_result", "actor": "codex", "data": {"id": "run", "output": "ok"}},
            answer("q", "final")])
    final = index.page()
    assert final["items"][1]["content"] == "final"
    assert final["items"][2]["output"] == "ok"
    for page in [empty, final]:
        assert page["epoch"] == first["epoch"]
        assert [(i["id"], i["cursor"]) for i in page["items"]] == [
            (i["id"], i["cursor"]) for i in first["items"]
        ]


def test_native_epoch_checks_language_version_and_cold_order_cache(tmp_path, monkeypatch):
    from cleo.desktop import timeline
    from cleo.i18n import language_context
    from tests.desktop.test_rewind import user

    service = _service(tmp_path)
    task = _task(service, tmp_path)
    manifest = service.store.update_manifest(task, native_history="codex")
    service.store.append_events(space="productivity", project="workspace", session_id=task,
                                events=[user("q", "hello")])
    index = timeline.TimelineIndex(service.store, manifest)
    with language_context("zh-CN"):
        original = index.page()
    with language_context("en"):
        translated = index.page()
        monkeypatch.setattr(timeline, "PROJECTION_VERSION", timeline.PROJECTION_VERSION + 1)
        upgraded = index.page()
        timeline._ordering.cache_clear()
        cold = index.page()
        assert cold == index.page()
    pages = [original, translated, upgraded, cold]
    assert len({page["epoch"] for page in pages}) == 4
    assert all([i["id"] for i in page["items"]] == ["q"] for page in pages)


def test_open_projects_native_history_once_and_reloads_changes(tmp_path, monkeypatch):
    from tests.desktop.test_rewind import answer, user

    service = _service(tmp_path)
    task = _task(service, tmp_path)
    service.store.update_manifest(task, native_history="codex")
    scope = dict(session_id=task, space="productivity", project="workspace")
    service.store.append_events(**scope, events=[user("a", "first"), answer("a", "one")])
    reads = []
    original = service.store.read_timeline_events

    def read(session_id, **kwargs):
        reads.append(session_id)
        return original(session_id, **kwargs)

    monkeypatch.setattr(service.store, "read_timeline_events", read)
    first = asyncio.run(service.load_thread(thread_id=task))
    assert reads == [task]
    assert first["items"][-1]["content"] == "one"
    service.store.append_events(**scope, events=[user("b", "next"), answer("b", "two")])
    second = asyncio.run(service.load_thread(thread_id=task))
    assert reads == [task, task]
    assert second["items"][-1]["content"] == "two"
    assert second["history"]["revision"] != first["history"]["revision"]
