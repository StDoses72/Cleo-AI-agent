"""A Codex task that Cleo and another Codex client take turns on (#210).

Codex lets one process write a session at a time. Cleo reads the saved history without
resuming, resumes only to send, lets go of an idle session, reports a held session before
anything is submitted, brings in what the other client ran, each once and in order, and never
sends a message twice when an acknowledgement is lost.

Most tests run the real ``DesktopService`` and ``AgentAdapter`` against ``NativeCodex``: one
Codex home with a writer lock, saved turns and a record of every turn actually executed.
"""

import asyncio
from types import SimpleNamespace

import pytest

from cleo.harnesses import AgentAdapter
from cleo.harnesses.capabilities import PROVIDER_CAPABILITIES
from cleo.harnesses.control import SessionOptions
from cleo.harnesses.models import AgentEvent, emit_event
from cleo.harnesses.provider import (
    NativeSessionBusyError,
    ProviderSession,
    ProviderTurn,
    SubmissionUncertainError,
)
from cleo.integrations.harnesses.codex import CodexProvider
from tests.desktop.test_service import FakeAdapter, _service
from tests.integrations.test_codex_handoff import native_turn


@pytest.fixture(autouse=True)
def _no_git(monkeypatch):
    monkeypatch.setattr("cleo.desktop.service.create_git_checkpoint", lambda *_a: None)
    monkeypatch.setattr("cleo.desktop.service.read_git_diff", lambda _cwd: None)


def _task(service, tmp_path, *, provider="codex", session_id="task-1", native="thread-1"):
    service.store.create_session(
        session_id=session_id, space="productivity", project="workspace", provider=provider,
        owner_type="user", native_session_id=native, cwd=str(tmp_path / "workspace"),
    )
    return session_id


async def _ignore(_event):
    pass


class NativeCodex:
    """One Codex home: the saved turns of one thread, its writer lock, and what really ran."""

    def __init__(self):
        self.turns: list[dict] = []
        # Turns run but not saved yet, with how many more reads miss them.
        self.unsaved: list[list] = []
        self.writer: str | None = None
        self.executed: list[tuple[str, str | None, str]] = []

    def acquire(self, owner):
        if self.writer not in (None, owner):
            raise NativeSessionBusyError("thread thread-1 already has an active writer")
        self.writer = owner

    def release(self, owner):
        if self.writer == owner:
            self.writer = None

    def run(self, owner, text, client_id=None, *, tools=(), saved_after=0):
        assert self.writer == owner, "only the writer runs turns"
        turn = native_turn(f"n{len(self.executed) + 1}", text, f"answer to {text}",
                           client_id=client_id, tools=tools)
        self.executed.append((owner, client_id, text))
        if saved_after:
            self.unsaved.append([turn, saved_after])
        else:
            self.turns.append(turn)
        return turn

    def read(self):
        for entry in list(self.unsaved):
            if entry[1] <= 0:
                self.turns.append(entry[0])
                self.unsaved.remove(entry)
            else:
                entry[1] -= 1
        return list(self.turns)


class CleoCodex:
    """Cleo's Codex provider against ``NativeCodex``; ``lose`` loses the next acknowledgement:
    "saved-later" ran the turn but a first read misses it, "never-arrived" did not run it."""

    name = "codex"
    provider_type = "codex_sdk"
    capabilities = PROVIDER_CAPABILITIES["codex_sdk"]

    def __init__(self, world):
        self.world = world
        self.tags: dict[str, str | None] = {}
        self.lose: str | None = None
        self.block: asyncio.Event | None = None
        self._turns = CodexProvider("model")

    async def create_session(self, project_path, model=None, **_kwargs):
        raise AssertionError("tasks here already exist")

    async def resume_session(self, native_id, project_path, model=None, **_kwargs):
        self.world.acquire("cleo")
        self.tags[native_id] = None
        return ProviderSession(id=native_id, native_id=native_id)

    def tag_next_turn(self, session_id, key):
        self.tags[session_id] = key

    async def prompt(self, session_id, prompt, on_event=None):
        tag, self.tags[session_id] = self.tags.get(session_id), None
        lose, self.lose = self.lose, None
        if lose == "never-arrived":
            raise SubmissionUncertainError("connection lost", submitted=None)
        turn = self.world.run("cleo", prompt, tag, saved_after=1 if lose else 0)
        if lose == "saved-later":
            raise SubmissionUncertainError("connection lost", submitted=None)
        await emit_event(on_event, AgentEvent(provider=self.name, type="runtime_turn_started",
                                              data={"native_turn_id": turn["id"]}))
        if self.block is not None:
            await self.block.wait()
        return ProviderTurn(native_session_id=session_id, turn_id=turn["id"], status="completed",
                            response=f"answer to {prompt}", error=None, events=())

    async def read_native_turns(self, _native_id):
        return tuple(self.world.read())

    def native_turn_events(self, turn):
        return self._turns.native_turn_events(turn)

    async def close(self, session_id):
        self.tags.pop(session_id, None)
        self.world.release("cleo")

    def session_options(self, _session_id):
        return SessionOptions()

    async def update_session_options(self, _session_id, **_changes):
        return SessionOptions()

    def session_native_id(self, session_id):
        return session_id

    async def enable_questions(self, _session_id):
        pass

    def pending_questions(self, _session_id):
        return []

    async def enable_user_approvals(self, _session_id):
        pass

    def permission_capabilities(self, _session_id):
        return {}

    async def cancel(self, _session_id):
        pass


def _world(service):
    world = NativeCodex()
    provider = CleoCodex(world)
    adapter = AgentAdapter(service.settings.active_directory_profile.root_path,
                           session_store=service.store)
    adapter.register(provider)
    service._adapter_instance = adapter
    return world, provider


def _conversation(thread):
    rows = []
    for item in thread["items"]:
        if item["type"] == "message":
            rows.append(("steer" if item.get("steer") else item["role"], item["content"]))
        elif item["type"] == "tool":
            rows.append(("tool", item.get("command") or item.get("name")))
    return rows


def _users(service, task):
    return [event["content"] for event in service.store.read_events(task)
            if event["type"] == "user_message"]


# Writing, releasing and a held session (210-2)


def test_writing_a_codex_message_does_not_resume_its_session(tmp_path):
    async def scenario():
        service = _service(tmp_path)
        world, _provider = _world(service)
        world.acquire("codex-desktop")
        task = _task(service, tmp_path)
        assert await service.prepare_thread(thread_id=task) == {"preparing": False}
        await asyncio.sleep(0)
        assert task not in service._session_openings and world.writer == "codex-desktop"

    asyncio.run(scenario())


class CountingAdapter(FakeAdapter):
    """Opens sessions and counts closes; ``close_failures`` closes fail first."""

    def __init__(self, store, *, close_failures=0):
        super().__init__(store)
        self.close_failures = close_failures
        self.questions: list[dict] = []

    async def resume_session(self, provider, native_id, **_kwargs):
        return SimpleNamespace(id="task-1", provider=provider)

    async def enable_questions(self, _session_id):
        pass

    def pending_questions(self, _session_id):
        return list(self.questions)

    async def close(self, session_id):
        self.closed.append(session_id)
        if self.close_failures:
            self.close_failures -= 1
            raise OSError("app-server did not exit")


def test_an_idle_codex_session_is_let_go_only_when_it_closes(tmp_path):
    async def scenario():
        service = _service(tmp_path)
        adapter = CountingAdapter(service.store, close_failures=1)
        service._adapter_instance = adapter
        task = _task(service, tmp_path)
        await service._ensure_productivity_session(service.store.load_manifest(task))
        # Waiting on an answer, or running (which covers approvals and saving), keeps it.
        adapter.questions = [{"id": "q1"}]
        assert await service.release_idle_sessions() == {"released": [], "failed": []}
        adapter.questions = []
        service._runs.start(task, asyncio.current_task(), "run-1")
        assert await service.release_idle_sessions() == {"released": [], "failed": []}
        service._runs.finish(task)
        # A close that fails is reported, and the session stays for the next try.
        result = await service.release_idle_sessions()
        assert result["released"] == [] and result["failed"][0]["threadId"] == task
        assert task in service._productivity_sessions
        assert await service.release_idle_sessions() == {"released": [task], "failed": []}
        assert adapter.closed == [task, task] and task not in service._productivity_sessions

    asyncio.run(scenario())


def test_after_cleo_lets_go_the_other_client_resumes_the_same_session(tmp_path):
    async def scenario():
        service = _service(tmp_path)
        world, _provider = _world(service)
        task = _task(service, tmp_path)
        await service.stream_turn(thread_id=task, prompt="from cleo", attachments=[], emit=_ignore)
        with pytest.raises(NativeSessionBusyError):
            world.acquire("codex-desktop")
        assert await service.release_idle_sessions() == {"released": [task], "failed": []}
        world.acquire("codex-desktop")
        world.run("codex-desktop", "from codex")
        assert service.store.load_manifest(task)["native_session_id"] == "thread-1"

    asyncio.run(scenario())


def test_a_turn_end_schedules_the_release_of_its_codex_session(tmp_path, monkeypatch):
    monkeypatch.setattr("cleo.desktop.service.IDLE_RELEASE_SECONDS", 0)

    async def scenario():
        service = _service(tmp_path)
        world, _provider = _world(service)
        task = _task(service, tmp_path)
        await service.stream_turn(thread_id=task, prompt="first", attachments=[], emit=_ignore)
        for _ in range(20):
            await asyncio.sleep(0)
        assert world.writer is None and task not in service._productivity_sessions

    asyncio.run(scenario())


# Sending from both ends, lost acknowledgements, reconnecting (210-3)


def test_near_simultaneous_sends_run_each_message_once_and_in_order(tmp_path):
    async def scenario():
        service = _service(tmp_path)
        world, _provider = _world(service)
        task = _task(service, tmp_path)
        # The other client holds the session and runs a turn while Cleo sends.
        world.acquire("codex-desktop")
        world.run("codex-desktop", "from codex")
        events = []

        async def emit(event):
            events.append(event)

        with pytest.raises(NativeSessionBusyError):
            await service.stream_turn(thread_id=task, prompt="from cleo", attachments=[],
                                      emit=emit)
        assert [owner for owner, *_ in world.executed] == ["codex-desktop"]
        assert _users(service, task) == [] and service._runs.unfinished(task) is None
        world.release("codex-desktop")
        await service.stream_turn(thread_id=task, prompt="from cleo", attachments=[], emit=_ignore)
        assert [text for *_, text in world.executed] == ["from codex", "from cleo"]
        # The other client's turn was brought in before Cleo's.
        assert _users(service, task) == ["from codex", "from cleo"]

    asyncio.run(scenario())


def test_a_lost_acknowledgement_never_sends_the_message_twice(tmp_path):
    """The turn ran, but the first read of the saved history misses it. Cleo says delivery is
    unknown, keeps the message's id, and the resend is recognised instead of run again."""
    async def scenario():
        service = _service(tmp_path)
        world, provider = _world(service)
        task = _task(service, tmp_path)
        provider.lose = "saved-later"
        events = []

        async def emit(event):
            events.append(event)

        with pytest.raises(SubmissionUncertainError):
            await service.stream_turn(thread_id=task, prompt="ship it", attachments=[], emit=emit)
        assert {"type": "delivery", "status": "unknown"} in events
        first_key = service.store.load_manifest(task)["unconfirmed_turn"]["turn_id"]
        assert world.executed == [("cleo", first_key, "ship it")]
        # The broken connection is dropped; the next send resumes afresh.
        assert world.writer is None and task not in service._productivity_sessions
        # Coming back to the window: not saved yet, so still unknown, never "resend".
        assert await service.sync_native_history(thread_id=task) == {
            "imported": 0, "unconfirmed": "unknown"}
        with pytest.raises(ValueError, match="已送达"):
            await service.stream_turn(thread_id=task, prompt="ship it", attachments=[],
                                      emit=_ignore)
        assert len(world.executed) == 1
        assert service.store.load_manifest(task).get("unconfirmed_turn") is None
        thread = await service.load_thread(thread_id=task)
        assert _conversation(thread) == [("user", "ship it"), ("assistant", "answer to ship it")]
        # A deliberate second send is a new message and runs.
        await service.stream_turn(thread_id=task, prompt="ship it", attachments=[], emit=_ignore)
        assert [text for *_, text in world.executed] == ["ship it", "ship it"]
        assert len({key for _, key, _ in world.executed}) == 2

    asyncio.run(scenario())


def test_a_lost_request_is_settled_by_the_resume_and_sent_once(tmp_path):
    async def scenario():
        service = _service(tmp_path)
        world, provider = _world(service)
        task = _task(service, tmp_path)
        provider.lose = "never-arrived"
        with pytest.raises(SubmissionUncertainError):
            await service.stream_turn(thread_id=task, prompt="ship it", attachments=[],
                                      emit=_ignore)
        assert world.executed == []
        assert (await service.sync_native_history(thread_id=task))["unconfirmed"] == "unknown"
        # Resuming takes the writer from a new app-server: the history is now complete, the
        # first message never arrived, and the resend runs once.
        await service.stream_turn(thread_id=task, prompt="ship it", attachments=[], emit=_ignore)
        assert [text for *_, text in world.executed] == ["ship it"]
        failed = [event for event in service.store.read_events(task)
                  if (event.get("data") or {}).get("delivery") == "not_delivered"]
        assert len(failed) == 1

    asyncio.run(scenario())


def test_cancel_reaches_only_the_run_it_names(tmp_path):
    async def scenario():
        service = _service(tmp_path)
        world, provider = _world(service)
        task = _task(service, tmp_path)
        provider.block = asyncio.Event()
        running = asyncio.create_task(service.stream_turn(
            thread_id=task, prompt="long", attachments=[], emit=_ignore, run_id="run-a"))
        for _ in range(200):
            if world.executed:
                break
            await asyncio.sleep(0.01)
        assert world.executed, "the run reached the harness"
        assert await service.cancel_run(thread_id=task, run_id="run-b") == {"cancelled": False}
        assert not running.done()
        assert await service.cancel_run(thread_id=task, run_id="run-a") == {"cancelled": True}
        await asyncio.gather(running, return_exceptions=True)
        provider.block = None
        await service.stream_turn(thread_id=task, prompt="next", attachments=[], emit=_ignore)
        assert [text for *_, text in world.executed] == ["long", "next"]

    asyncio.run(scenario())


def test_after_a_reconnect_both_ends_continue_in_order(tmp_path):
    async def scenario():
        service = _service(tmp_path)
        world, _provider = _world(service)
        task = _task(service, tmp_path)
        await service.stream_turn(thread_id=task, prompt="cleo 1", attachments=[], emit=_ignore)
        await service.release_idle_sessions()
        world.acquire("codex-desktop")
        world.run("codex-desktop", "codex 1", tools=("ls",))
        world.release("codex-desktop")
        for _ in range(3):
            assert (await service.sync_native_history(thread_id=task))["imported"] in {0, 1}
        await service.stream_turn(thread_id=task, prompt="cleo 2", attachments=[], emit=_ignore)
        thread = await service.load_thread(thread_id=task)
        assert _conversation(thread) == [
            ("user", "cleo 1"), ("assistant", "answer to cleo 1"),
            ("user", "codex 1"), ("tool", "ls"), ("assistant", "answer to codex 1"),
            ("user", "cleo 2"), ("assistant", "answer to cleo 2"),
        ]
        assert [text for *_, text in world.executed] == ["cleo 1", "codex 1", "cleo 2"]

    asyncio.run(scenario())


# Bringing in and completing turns (210-1)


def _reader(service, turns):
    """A real AgentAdapter whose Codex provider reads ``turns`` as the saved history."""
    provider = CodexProvider("model")

    async def read_native_turns(_native_id):
        if isinstance(turns, Exception):
            raise turns
        return tuple(turns)

    provider.read_native_turns = read_native_turns
    adapter = AgentAdapter(service.settings.active_directory_profile.root_path,
                           session_store=service.store)
    adapter.register(provider)
    service._adapter_instance = adapter
    return adapter


def test_turns_run_in_another_client_appear_once_in_native_order(tmp_path):
    async def scenario():
        service = _service(tmp_path)
        task = _task(service, tmp_path)
        service.store.append_events(space="productivity", project="workspace", session_id=task,
                                    events=[
            {"id": "turn-a", "type": "user_message", "actor": "agent", "content": "from cleo"},
            {"id": "turn-a:answer", "type": "assistant_message", "actor": "codex",
             "content": "answer to from cleo"},
            {"type": "session_completed", "actor": "system",
             "data": {"turn_id": "turn-a", "native_turn_id": "n1"}},
        ])
        turns = [
            native_turn("n1", "from cleo", "answer to from cleo", client_id="turn-a"),
            native_turn("n2", "from codex", "codex answer", tools=("ls",)),
            native_turn("n3", "still running", "", status="inProgress"),
        ]
        _reader(service, turns)
        assert (await service.sync_native_history(thread_id=task))["imported"] == 1
        assert (await service.sync_native_history(thread_id=task))["imported"] == 0
        turns[2] = native_turn("n3", "still running", "finished")
        assert (await service.sync_native_history(thread_id=task))["imported"] == 1
        before = service.store.read_events(task)
        assert (await service.sync_native_history(thread_id=task))["imported"] == 0
        assert len(service.store.read_events(task)) == len(before)
        thread = await service.load_thread(thread_id=task)
        assert _conversation(thread) == [
            ("user", "from cleo"), ("assistant", "answer to from cleo"),
            ("user", "from codex"), ("tool", "ls"), ("assistant", "codex answer"),
            ("user", "still running"), ("assistant", "finished"),
        ]

    asyncio.run(scenario())


def test_an_own_turn_saved_after_a_failure_is_completed_not_skipped(tmp_path):
    """The review's case: the log holds only the message and a failure; the saved native turn
    with the same id later has its reply and tools. They are filled in under the same turn."""
    async def scenario():
        service = _service(tmp_path)
        task = _task(service, tmp_path)
        service.store.append_events(space="productivity", project="workspace", session_id=task,
                                    events=[
            {"id": "turn-a", "type": "user_message", "actor": "agent", "content": "do it"},
        ])
        service.store.set_status(task, "failed", error="connection lost")
        turns = [native_turn("n1", "do it", "done it", client_id="turn-a", tools=("ls",)),
                 native_turn("n2", "next elsewhere", "ok")]
        _reader(service, turns)
        first = await service.sync_native_history(thread_id=task)
        assert first == {"imported": 2, "unconfirmed": None}
        count = len(service.store.read_events(task))
        assert (await service.sync_native_history(thread_id=task))["imported"] == 0
        assert len(service.store.read_events(task)) == count
        assert _users(service, task) == ["do it", "next elsewhere"]
        thread = await service.load_thread(thread_id=task)
        assert _conversation(thread) == [
            ("user", "do it"), ("tool", "ls"), ("assistant", "done it"),
            ("user", "next elsewhere"), ("assistant", "ok"),
        ]

    asyncio.run(scenario())


def test_input_added_to_a_turn_elsewhere_is_kept_in_its_place(tmp_path):
    async def scenario():
        service = _service(tmp_path)
        task = _task(service, tmp_path)
        _cleo_done(service, task)
        turn = native_turn("n2", "start", "finished", tools=("ls",))
        turn["items"].insert(3, {"type": "userMessage", "id": "n2-u2",
                                 "content": [{"type": "text", "text": "also run tests"}]})
        _reader(service, [native_turn("n1", "hi", "hello", client_id="turn-a"), turn])
        assert (await service.sync_native_history(thread_id=task))["imported"] == 1
        thread = await service.load_thread(thread_id=task)
        assert _conversation(thread)[2:] == [
            ("user", "start"), ("tool", "ls"), ("steer", "also run tests"),
            ("assistant", "finished"),
        ]

    asyncio.run(scenario())


def _cleo_done(service, task):
    service.store.append_events(space="productivity", project="workspace", session_id=task,
                                events=[
        {"id": "turn-a", "type": "user_message", "actor": "agent", "content": "hi"},
        {"id": "turn-a:answer", "type": "assistant_message", "actor": "codex",
         "content": "hello"},
        {"type": "session_completed", "actor": "system",
         "data": {"turn_id": "turn-a", "native_turn_id": "n1"}},
    ])


def test_a_task_from_before_message_ids_keeps_its_turns_and_gains_the_other_clients(tmp_path):
    async def scenario():
        service = _service(tmp_path)
        task = _task(service, tmp_path)
        # An older Cleo logged neither native turn ids nor message ids; Codex saw the prompt
        # behind Cleo's context.
        service.store.append_events(space="productivity", project="workspace", session_id=task,
                                    events=[
            {"id": "turn-old", "type": "user_message", "actor": "agent", "content": "old ask"},
        ])
        turns = [native_turn("n1", "Preferences...\n\nCurrent user request:\nold ask", "old"),
                 native_turn("n2", "tail from codex", "tail answer")]
        _reader(service, turns)
        assert (await service.sync_native_history(thread_id=task))["imported"] == 1
        assert (await service.sync_native_history(thread_id=task))["imported"] == 0
        assert _users(service, task) == ["old ask", "tail from codex"]

    asyncio.run(scenario())


def test_a_send_whose_history_read_fails_stops_before_submitting(tmp_path):
    """Sending on without the read would log the new turn ahead of turns it follows."""
    async def scenario():
        service = _service(tmp_path)
        world, provider = _world(service)
        task = _task(service, tmp_path)
        world.turns.append(native_turn("n0", "from codex", "codex answer"))
        reads = provider.read_native_turns

        async def broken(_native_id):
            raise OSError("history unreadable")

        provider.read_native_turns = broken
        with pytest.raises(RuntimeError, match="未发送"):
            await service.stream_turn(thread_id=task, prompt="from cleo", attachments=[],
                                      emit=_ignore)
        assert world.executed == [] and _users(service, task) == []
        provider.read_native_turns = reads
        await service.release_idle_sessions()
        await service.stream_turn(thread_id=task, prompt="from cleo", attachments=[], emit=_ignore)
        assert _users(service, task) == ["from codex", "from cleo"]

    asyncio.run(scenario())


def test_history_is_not_read_while_cleo_holds_the_session_or_runs_here(tmp_path):
    async def scenario():
        service = _service(tmp_path)
        world, provider = _world(service)
        task = _task(service, tmp_path)
        reads = []
        read = provider.read_native_turns

        async def counted(native_id):
            reads.append(native_id)
            return await read(native_id)

        provider.read_native_turns = counted
        await service.stream_turn(thread_id=task, prompt="one", attachments=[], emit=_ignore)
        assert len(reads) == 1
        await service.stream_turn(thread_id=task, prompt="two", attachments=[], emit=_ignore)
        assert (await service.sync_native_history(thread_id=task))["imported"] == 0
        assert len(reads) == 1
        await service.release_idle_sessions()
        service._runs.start(task, asyncio.current_task(), "run-x")
        assert (await service.sync_native_history(thread_id=task))["imported"] == 0
        service._runs.finish(task)
        assert (await service.sync_native_history(thread_id=task))["imported"] == 0
        assert len(reads) == 2

    asyncio.run(scenario())


def test_send_stages_count_from_the_click(tmp_path):
    """#183: the window reports when the user clicked and what it did first; the reply timing
    gives each backend mark from the click as well."""
    import time

    async def scenario():
        service = _service(tmp_path)
        _world(service)
        task = _task(service, tmp_path)
        events = []

        async def emit(event):
            events.append(event)

        now = time.time() * 1000
        await service.stream_turn(
            thread_id=task, prompt="go", attachments=[], emit=emit,
            timing={"clickedAt": now - 900, "requestedAt": now - 20,
                    "stages": {"createThreadMs": 850}})
        summary = [event["timing"] for event in events if event["type"] == "timing"][-1]
        assert summary["client"]["clickToRequestMs"] == 880
        assert summary["client"]["stages"] == {"createThreadMs": 850}
        assert summary["sessionOpen"] == "resumed"
        marks, from_click = summary["marks"], summary["fromClick"]
        assert set(marks) == {"sessionReady", "handedOff", "accepted"}
        for name, value in marks.items():
            assert from_click[name] >= value + 900
        assert {"type": "delivery", "status": "received"} in events

    asyncio.run(scenario())


def test_malformed_client_timing_is_ignored():
    from cleo.desktop.service import client_send_timing

    assert client_send_timing(None) is None
    assert client_send_timing({"clickedAt": "x", "requestedAt": 1}) is None
    assert client_send_timing({"clickedAt": 5, "requestedAt": 1}) is None
    assert client_send_timing({"clickedAt": True, "requestedAt": 2}) is None
