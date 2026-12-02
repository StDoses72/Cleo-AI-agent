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
            # A process gives up the writer by exiting, which saves what it took.
            self.turns.extend(entry[0] for entry in self.unsaved)
            self.unsaved.clear()
            self.writer = None

    def run(self, owner, text, client_id=None, *, tools=(), saved_after=0, status="completed"):
        assert self.writer == owner, "only the writer runs turns"
        turn = native_turn(f"n{len(self.executed) + 1}", text, f"answer to {text}",
                           client_id=client_id, tools=tools, status=status)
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
    "saved-later" ran the turn but a first read misses it, "never-arrived" did not run it,
    "answer-late" started the turn, which is still running, and only answered too late."""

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
        if lose == "answer-late":
            turn = self.world.run("cleo", prompt, tag, status="inProgress")
            raise SubmissionUncertainError("answer late", submitted=True, running=True,
                                           connected=True, native_turn_id=turn["id"])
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


def test_writing_a_codex_message_opens_its_session_ahead_of_the_send(tmp_path, monkeypatch):
    """The send is not the first call to the harness (#183): writing opens the session. Unused,
    it is let go when the window goes to the back or after it stays idle; and when another client
    holds the session, the early open fails quietly and the send reports it."""
    async def scenario():
        service = _service(tmp_path)
        world, _provider = _world(service)
        task = _task(service, tmp_path)
        assert await service.prepare_thread(thread_id=task) == {"preparing": True}
        for _ in range(5):
            await asyncio.sleep(0)
        assert task in service._productivity_sessions and world.writer == "cleo"
        assert await service.release_idle_sessions() == {"released": [task], "failed": []}
        # Written and left alone: released once idle.
        monkeypatch.setattr("cleo.desktop.service.IDLE_RELEASE_SECONDS", 0)
        await service.prepare_thread(thread_id=task)
        for _ in range(20):
            await asyncio.sleep(0)
        assert world.writer is None and task not in service._productivity_sessions
        world.acquire("codex-desktop")
        assert await service.prepare_thread(thread_id=task) == {"preparing": True}
        for _ in range(5):
            await asyncio.sleep(0)
        assert task not in service._productivity_sessions and world.writer == "codex-desktop"
        with pytest.raises(NativeSessionBusyError):
            await service.stream_turn(thread_id=task, prompt="from cleo", attachments=[],
                                      emit=_ignore)
        assert world.executed == [] and _users(service, task) == []

    asyncio.run(scenario())


def test_going_to_the_back_lets_go_of_a_session_that_is_still_opening(tmp_path):
    """Left alone it would finish opening and stay held while the window is in the back."""
    async def scenario():
        service = _service(tmp_path)
        world, provider = _world(service)
        task = _task(service, tmp_path)
        gate = asyncio.Event()
        resume = provider.resume_session

        async def slow(*args, **kwargs):
            await gate.wait()
            return await resume(*args, **kwargs)

        provider.resume_session = slow
        await service.prepare_thread(thread_id=task)
        releasing = asyncio.create_task(service.release_idle_sessions())
        for _ in range(5):
            await asyncio.sleep(0)
        assert not releasing.done()
        gate.set()
        assert await releasing == {"released": [task], "failed": []}
        assert world.writer is None and task not in service._productivity_sessions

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


async def _lose_once(service, world, provider, task, how, *, run_id="op-1", attachments=None):
    """Send "ship it" as operation ``run_id`` and lose its acknowledgement ``how``."""
    events = []

    async def emit(event):
        events.append(event)

    provider.lose = how
    with pytest.raises(SubmissionUncertainError):
        await service.stream_turn(thread_id=task, prompt="ship it",
                                  attachments=attachments or [], emit=emit, run_id=run_id)
    assert {"type": "delivery", "status": "unknown"} in events
    # The broken connection is closed; the next send resumes afresh.
    assert world.writer is None and task not in service._productivity_sessions
    return service.store.load_manifest(task)["operations"][run_id]


async def _retry(service, task, run_id="op-1", prompt="ship it"):
    events = []

    async def emit(event):
        events.append(event)

    try:
        await service.stream_turn(thread_id=task, prompt=prompt, attachments=[], emit=emit,
                                  run_id=run_id)
    except ValueError as error:
        assert "已送达" in str(error)
    return [event["status"] for event in events if event["type"] == "delivery"]


@pytest.mark.parametrize("focus_syncs", [0, 1, 3])
def test_a_lost_acknowledgement_runs_its_operation_once(tmp_path, focus_syncs):
    """The turn ran, but a first read of the saved history misses it. However often the window
    comes back to the front meanwhile, retrying the same operation is recognised; a new message
    with the same text is a new operation and runs."""
    async def scenario():
        service = _service(tmp_path)
        world, provider = _world(service)
        task = _task(service, tmp_path)
        key = await _lose_once(service, world, provider, task, "saved-later")
        assert world.executed == [("cleo", key, "ship it")]
        assert service.store.load_manifest(task)["status"] == "failed"
        for _ in range(focus_syncs):
            await service.sync_native_history(thread_id=task)
        if focus_syncs:
            # Completed from the saved history, the task no longer shows the turn as failed.
            assert service.store.load_manifest(task)["status"] == "completed"
        assert await _retry(service, task) == ["already-delivered"]
        assert await _retry(service, task) == ["already-delivered"]
        assert len(world.executed) == 1
        thread = await service.load_thread(thread_id=task)
        assert _conversation(thread) == [("user", "ship it"), ("assistant", "answer to ship it")]
        assert service.store.load_manifest(task)["status"] != "failed"
        # The same words sent again on purpose: a new operation, sent once.
        assert await _retry(service, task, run_id="op-2") == ["received"]
        assert [text for *_, text in world.executed] == ["ship it", "ship it"]

    asyncio.run(scenario())


def test_a_session_opened_early_still_settles_before_the_retry(tmp_path):
    """A permission change (or anything) may open the session before the retry; the retry is
    still checked against a read made while holding the writer."""
    async def scenario():
        service = _service(tmp_path)
        world, provider = _world(service)
        task = _task(service, tmp_path)
        await _lose_once(service, world, provider, task, "saved-later")
        await service._ensure_productivity_session(service.store.load_manifest(task))
        assert await _retry(service, task) == ["already-delivered"]
        assert len(world.executed) == 1

    asyncio.run(scenario())


def test_a_lost_request_is_settled_by_the_resume_and_sent_once(tmp_path):
    async def scenario():
        service = _service(tmp_path)
        world, provider = _world(service)
        task = _task(service, tmp_path)
        key = await _lose_once(service, world, provider, task, "never-arrived")
        assert world.executed == []
        assert (await service.sync_native_history(thread_id=task))["unconfirmed"] == {
            key: "unknown"}
        # Resuming takes the writer from a new app-server: the history is now complete, the
        # first message never arrived, and the retry runs once.
        assert await _retry(service, task) == ["received"]
        assert [text for *_, text in world.executed] == ["ship it"]
        failed = [event for event in service.store.read_events(task)
                  if (event.get("data") or {}).get("delivery") == "not_delivered"]
        assert len(failed) == 1

    asyncio.run(scenario())


def test_an_operation_that_reached_the_harness_is_never_run_again(tmp_path):
    """Replaying a run id that arrived sends nothing: after a plain send, and after the resend
    that followed a lost request, also once Cleo has let go and resumed in between."""
    async def scenario():
        service = _service(tmp_path)
        world, provider = _world(service)
        task = _task(service, tmp_path)
        assert await _retry(service, task, run_id="op-0", prompt="hello") == ["received"]
        for _ in range(2):
            assert await _retry(service, task, run_id="op-0", prompt="hello") == [
                "already-delivered"]
        await _lose_once(service, world, provider, task, "never-arrived")
        assert await _retry(service, task) == ["received"]
        await service.release_idle_sessions()
        assert await _retry(service, task) == ["already-delivered"]
        assert [text for *_, text in world.executed] == ["hello", "ship it"]
        # The same words under a new id are a new message.
        assert await _retry(service, task, run_id="op-2") == ["received"]
        assert len(world.executed) == 3

    asyncio.run(scenario())


def test_many_lost_acknowledgements_keep_the_first_operation(tmp_path):
    async def scenario():
        service = _service(tmp_path)
        world, provider = _world(service)
        task = _task(service, tmp_path)
        for number in range(21):
            await _lose_once(service, world, provider, task, "saved-later",
                             run_id=f"op-{number}")
        assert len(world.executed) == 21
        assert await _retry(service, task, run_id="op-0") == ["already-delivered"]
        assert len(world.executed) == 21

    asyncio.run(scenario())


def test_delivery_records_still_unknown_are_never_dropped():
    from cleo.harnesses.service import SETTLED_DELIVERY_RECORDS, settled_tail

    records = {"first": {"state": "unknown"}}
    records.update({f"k{number}": {"state": "delivered"}
                    for number in range(SETTLED_DELIVERY_RECORDS + 50)})
    kept = settled_tail(records)
    assert list(kept)[:2] == ["first", "k50"] and len(kept) == SETTLED_DELIVERY_RECORDS + 1


def test_a_late_answer_leaves_the_running_turn_to_its_process(tmp_path):
    """``turn/start`` answered too late and the history shows the turn in progress: its process
    is not stopped under it. Cleo keeps the session, submits nothing behind the turn, and lets
    go once the turn has ended and its reply is in the task."""
    async def scenario():
        service = _service(tmp_path)
        world, provider = _world(service)
        task = _task(service, tmp_path)
        closes = []
        close = provider.close

        async def counted(session_id):
            closes.append(session_id)
            await close(session_id)

        provider.close = counted
        provider.lose = "answer-late"
        events = []

        async def emit(event):
            events.append(event)

        with pytest.raises(SubmissionUncertainError):
            await service.stream_turn(thread_id=task, prompt="long job", attachments=[],
                                      emit=emit, run_id="op-1")
        assert {"type": "delivery", "status": "received"} in events
        assert closes == [] and world.writer == "cleo"
        assert await service.release_idle_sessions() == {"released": [], "failed": []}
        with pytest.raises(RuntimeError, match="仍在"):
            await service.stream_turn(thread_id=task, prompt="next", attachments=[],
                                      emit=_ignore, run_id="op-2")
        assert await _retry(service, task, prompt="long job") == ["already-delivered"]
        assert closes == [] and len(world.executed) == 1 and _users(service, task) == [
            "long job"]
        world.turns[-1]["status"] = "completed"
        assert (await service.sync_native_history(thread_id=task))["imported"] == 1
        thread = await service.load_thread(thread_id=task)
        assert _conversation(thread) == [("user", "long job"),
                                         ("assistant", "answer to long job")]
        assert await service.release_idle_sessions() == {"released": [task], "failed": []}
        assert len(closes) == 1 and world.writer is None
        await service.stream_turn(thread_id=task, prompt="next", attachments=[], emit=_ignore,
                                  run_id="op-2")
        assert [text for *_, text in world.executed] == ["long job", "next"]

    asyncio.run(scenario())


def test_a_process_left_with_a_turn_that_stops_answering_is_closed(tmp_path):
    async def scenario():
        service = _service(tmp_path)
        world, provider = _world(service)
        task = _task(service, tmp_path)
        provider.lose = "answer-late"
        with pytest.raises(SubmissionUncertainError):
            await service.stream_turn(thread_id=task, prompt="long job", attachments=[],
                                      emit=_ignore, run_id="op-1")
        reads = provider.read_native_turns

        async def dead(_native_id):
            raise OSError("app-server gone")

        provider.read_native_turns = dead
        # Not stopped on a guess by a release; a send the user makes closes it.
        assert await service.release_idle_sessions() == {"released": [], "failed": []}
        with pytest.raises(RuntimeError, match="未发送"):
            await service.stream_turn(thread_id=task, prompt="next", attachments=[],
                                      emit=_ignore, run_id="op-2")
        assert world.writer is None and task not in service._productivity_sessions
        provider.read_native_turns = reads
        world.turns[-1]["status"] = "completed"
        await service.stream_turn(thread_id=task, prompt="next", attachments=[], emit=_ignore,
                                  run_id="op-2")
        assert [text for *_, text in world.executed] == ["long job", "next"]

    asyncio.run(scenario())


def test_the_same_words_with_other_files_are_another_message(tmp_path):
    async def scenario():
        service = _service(tmp_path)
        world, provider = _world(service)
        task = _task(service, tmp_path)
        (tmp_path / "workspace" / "a.txt").write_text("a", encoding="utf-8")
        await _lose_once(service, world, provider, task, "saved-later",
                         attachments=[{"path": str(tmp_path / "workspace" / "a.txt"),
                                       "name": "a.txt"}])
        assert await _retry(service, task, run_id="op-3") == ["received"]
        assert len(world.executed) == 2

    asyncio.run(scenario())


def test_an_immediate_resend_after_a_failed_read_reads_again(tmp_path):
    """No focus change in between: the session stays open, but its history is still unsettled,
    so the resend reads it before submitting anything."""
    async def scenario():
        service = _service(tmp_path)
        world, provider = _world(service)
        task = _task(service, tmp_path)
        world.turns.append(native_turn("n0", "from codex", "codex answer"))
        reads = []
        read = provider.read_native_turns

        async def flaky(native_id):
            reads.append(native_id)
            if len(reads) == 1:
                raise OSError("history unreadable")
            return await read(native_id)

        provider.read_native_turns = flaky
        with pytest.raises(RuntimeError, match="未发送"):
            await service.stream_turn(thread_id=task, prompt="from cleo", attachments=[],
                                      emit=_ignore)
        assert task in service._productivity_sessions and world.executed == []
        await service.stream_turn(thread_id=task, prompt="from cleo", attachments=[], emit=_ignore)
        assert len(reads) == 2
        assert _users(service, task) == ["from codex", "from cleo"]

    asyncio.run(scenario())


def test_a_broken_session_that_will_not_close_is_closed_before_the_next_send(tmp_path):
    async def scenario():
        service = _service(tmp_path)
        world, provider = _world(service)
        task = _task(service, tmp_path)
        close = provider.close
        attempts = []

        async def stubborn(session_id):
            attempts.append(session_id)
            if len(attempts) == 1:
                raise RuntimeError("app-server still running")
            await close(session_id)

        provider.close = stubborn
        provider.lose = "never-arrived"
        with pytest.raises(SubmissionUncertainError):
            await service.stream_turn(thread_id=task, prompt="ship it", attachments=[],
                                      emit=_ignore, run_id="op-1")
        # Still listed (and still the writer) until it closes.
        assert task in service._productivity_sessions and world.writer == "cleo"
        assert await service.release_idle_sessions() == {"released": [task], "failed": []}
        assert world.writer is None and len(attempts) == 2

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
        assert first == {"imported": 2, "unconfirmed": {}}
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


def test_a_tool_result_missing_after_its_start_is_filled_in(tmp_path):
    """The log has the tool's start (streamed live) but not its result: the result, reply and end
    are added, the start is not repeated, and refreshing again adds nothing."""
    async def scenario():
        service = _service(tmp_path)
        task = _task(service, tmp_path)
        service.store.append_events(space="productivity", project="workspace", session_id=task,
                                    events=[
            {"id": "turn-a", "type": "user_message", "actor": "agent", "content": "do it"},
            {"id": "turn-a:live-tool", "type": "tool_call", "actor": "codex", "data": {
                "turn_id": "turn-a", "timeline_id": "turn-a:tool:n1-ls",
                "provider_event_type": "item/started", "schema_version": 2,
                "payload": {"item": {"type": "commandExecution", "id": "n1-ls",
                                     "command": "ls", "status": "inProgress"}}}},
        ])
        service.store.set_status(task, "failed", error="connection lost")
        _reader(service, [native_turn("n1", "do it", "done it", client_id="turn-a",
                                      tools=("ls",))])
        assert (await service.sync_native_history(thread_id=task))["imported"] == 1
        kinds = [event["type"] for event in service.store.read_events(task)
                 if (event.get("data") or {}).get("turn_id") == "turn-a"
                 and event["type"].startswith("tool")]
        assert kinds == ["tool_call", "tool_result"]
        count = len(service.store.read_events(task))
        assert (await service.sync_native_history(thread_id=task))["imported"] == 0
        assert len(service.store.read_events(task)) == count
        assert service.store.load_manifest(task)["status"] == "completed"
        thread = await service.load_thread(thread_id=task)
        tool = next(item for item in thread["items"] if item["type"] == "tool")
        assert tool["status"] == "done" and tool["output"] == "ok"

    asyncio.run(scenario())


def test_an_old_message_matches_one_native_turn_only(tmp_path):
    """An old "OK" is matched to its native turn once; the other client sending "OK" later is a
    new turn and is added, and refreshing keeps both in order."""
    async def scenario():
        service = _service(tmp_path)
        task = _task(service, tmp_path)
        service.store.append_events(space="productivity", project="workspace", session_id=task,
                                    events=[
            {"id": "turn-old", "type": "user_message", "actor": "agent", "content": "OK"},
            {"id": "turn-old:answer", "type": "assistant_message", "actor": "codex",
             "content": "first"},
        ])
        turns = [native_turn("n1", "OK", "first")]
        _reader(service, turns)
        assert (await service.sync_native_history(thread_id=task))["imported"] == 0
        turns.append(native_turn("n2", "OK", "second"))
        assert (await service.sync_native_history(thread_id=task))["imported"] == 1
        for _ in range(2):
            assert (await service.sync_native_history(thread_id=task))["imported"] == 0
        thread = await service.load_thread(thread_id=task)
        assert _conversation(thread) == [("user", "OK"), ("assistant", "first"),
                                         ("user", "OK"), ("assistant", "second")]

    asyncio.run(scenario())


def test_the_same_words_from_the_other_client_are_not_cleos_undelivered_message(tmp_path):
    """Cleo's message never arrived; the other client then sends the same words itself. That
    turn is the other client's and is added whole, Cleo's message stays as not delivered, and
    refreshing again changes nothing."""
    async def scenario():
        service = _service(tmp_path)
        world, provider = _world(service)
        task = _task(service, tmp_path)
        key = await _lose_once(service, world, provider, task, "never-arrived")
        world.acquire("codex-desktop")
        world.run("codex-desktop", "ship it", tools=("ls",))
        world.release("codex-desktop")
        first = await service.sync_native_history(thread_id=task)
        assert first == {"imported": 1, "unconfirmed": {key: "unknown"}}
        # Cleo resumes for another message: holding the writer, its own never arrived.
        await service.stream_turn(thread_id=task, prompt="next", attachments=[], emit=_ignore,
                                  run_id="op-9")
        manifest = service.store.load_manifest(task)
        assert manifest["unconfirmed_turns"][key] == {"state": "not_delivered"}
        assert not manifest.get("native_legacy_turns")
        await service.release_idle_sessions()
        count = len(service.store.read_events(task))
        assert (await service.sync_native_history(thread_id=task))["imported"] == 0
        assert len(service.store.read_events(task)) == count
        thread = await service.load_thread(thread_id=task)
        assert _conversation(thread) == [
            ("user", "ship it"),
            ("user", "ship it"), ("tool", "ls"), ("assistant", "answer to ship it"),
            ("user", "next"), ("assistant", "answer to next"),
        ]
        failed = [event for event in service.store.read_events(task)
                  if (event.get("data") or {}).get("delivery") == "not_delivered"]
        assert [event["data"]["turn_id"] for event in failed] == [key]

    asyncio.run(scenario())


def test_a_turn_running_elsewhere_reads_as_interrupted_and_is_not_taken_yet(tmp_path):
    """Found on a real machine: read from another process, a turn in progress (running a tool,
    waiting on an approval) has the status "interrupted". Brought in then, it stayed cancelled
    with no reply. It is taken once it has ended; holding the writer, an interrupted turn is
    final."""
    async def scenario():
        service = _service(tmp_path)
        task = _task(service, tmp_path)
        _cleo_done(service, task)
        turns = [native_turn("n1", "hi", "hello", client_id="turn-a"),
                 native_turn("n2", "slow job", "", status="interrupted")]
        adapter = _reader(service, turns)
        for _ in range(2):
            assert (await service.sync_native_history(thread_id=task))["imported"] == 0
        assert _users(service, task) == ["hi"]
        turns[1] = native_turn("n2", "slow job", "slow-done", tools=("sleep 25",))
        assert (await service.sync_native_history(thread_id=task))["imported"] == 1
        thread = await service.load_thread(thread_id=task)
        assert _conversation(thread)[2:] == [("user", "slow job"), ("tool", "sleep 25"),
                                             ("assistant", "slow-done")]
        # Cleo holding the writer: nobody else can be running the newest turn.
        turns.append(native_turn("n3", "stopped there", "", status="interrupted"))
        assert (await service.sync_native_history(thread_id=task))["imported"] == 0
        result = await adapter.sync_native_history("codex", task, authoritative=True)
        assert result["imported"] == 1 and _users(service, task)[-1] == "stopped there"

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
        # This harness only returns its finished reply: that is the first reply event.
        assert set(marks) == {"sessionReady", "handedOff", "accepted", "firstEvent"}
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


def test_waiting_before_the_timing_starts_counts_from_the_click(tmp_path, monkeypatch):
    """The backend may wait (permissions, background work) before the reply timing starts; the
    marks from the click include that wait, and a harness echoing the user's message is not
    its first reply."""
    import time

    async def scenario():
        service = _service(tmp_path)
        world, provider = _world(service)
        task = _task(service, tmp_path)
        apply = service._apply_routing_permissions

        async def slow(*args, **kwargs):
            await asyncio.sleep(0.3)
            return await apply(*args, **kwargs)

        monkeypatch.setattr(service, "_apply_routing_permissions", slow)
        prompt = provider.prompt

        async def echoing(session_id, text, on_event=None):
            async def relay(event):
                await on_event(event)
                if event.type == "runtime_turn_started":
                    await on_event(AgentEvent(
                        provider="codex", type="provider_event",
                        data={"provider_event_type": "item/completed", "payload": {
                            "item": {"type": "userMessage", "id": "u1", "content": []}}}))
                    await asyncio.sleep(0.2)
                    await on_event(AgentEvent(
                        provider="codex", type="assistant_message_chunk", text="hi",
                        data={"provider_event_type": "item/agentMessage/delta",
                              "payload": {"itemId": "a1", "phase": "final_answer"}}))
            return await prompt(session_id, text, relay)

        provider.prompt = echoing
        events = []

        async def emit(event):
            events.append(event)

        now = time.time() * 1000
        await service.stream_turn(thread_id=task, prompt="go", attachments=[], emit=emit,
                                  timing={"clickedAt": now - 100, "requestedAt": now})
        summary = [event["timing"] for event in events if event["type"] == "timing"][-1]
        assert summary["client"]["backendBeforeTimingMs"] >= 290
        assert summary["fromClick"]["handedOff"] >= 100 + 300
        assert summary["marks"]["firstEvent"] - summary["marks"]["accepted"] >= 190

    asyncio.run(scenario())


def test_the_first_reply_is_marked_when_it_arrives_not_after_saving(tmp_path):
    """A harness that only returns its finished reply: the mark is taken when the reply is in
    hand. Time Cleo then spends saving and notifying the window does not move it."""
    async def scenario():
        service = _service(tmp_path)
        _world(service)
        task = _task(service, tmp_path)
        events = []

        async def emit(event):
            events.append(event)
            if event["type"] == "runtime":
                await asyncio.sleep(0.4)

        await service.stream_turn(thread_id=task, prompt="go", attachments=[], emit=emit)
        marks = [event["timing"] for event in events if event["type"] == "timing"][-1]["marks"]
        assert marks["firstEvent"] - marks["accepted"] < 200

    asyncio.run(scenario())
