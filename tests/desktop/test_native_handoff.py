"""A Codex task that Cleo and another Codex client take turns on (#210).

Codex lets one process write a session at a time. Cleo reads the saved history without
resuming, resumes only to send, lets go of an idle session, reports a held session before
anything is submitted, and shows the turns another client ran, each once and in order.
"""

import asyncio
from types import SimpleNamespace

import pytest

from cleo.harnesses import AgentAdapter
from cleo.harnesses.provider import NativeSessionBusyError
from cleo.integrations.harnesses.codex import CodexProvider
from tests.desktop.test_service import FakeAdapter, FakeProviderMetadata, _service
from tests.integrations.test_codex_handoff import native_turn


def _task(service, tmp_path, *, provider="codex", session_id="task-1", native="thread-1"):
    service.store.create_session(
        session_id=session_id, space="productivity", project="workspace", provider=provider,
        owner_type="user", native_session_id=native, cwd=str(tmp_path / "workspace"),
    )
    return session_id


def test_writing_a_codex_message_does_not_resume_its_session(tmp_path):
    async def scenario():
        service = _service(tmp_path)
        adapter = FakeAdapter(service.store)
        service._adapter_instance = adapter

        async def resume_session(*_args, **_kwargs):
            pytest.fail("writing a draft must not take the Codex session's writer")

        adapter.resume_session = resume_session
        task = _task(service, tmp_path)
        assert await service.prepare_thread(thread_id=task) == {"preparing": False}
        await asyncio.sleep(0)
        assert task not in service._session_openings

    asyncio.run(scenario())


class CountingAdapter(FakeAdapter):
    """Resumes and runs turns, counting both; the first resumes may find the writer held."""

    def __init__(self, store, *, busy=0):
        super().__init__(store)
        self.busy = busy
        self.resumed: list[str] = []
        self.prompts: list[str] = []
        self.questions: list[dict] = []

    async def resume_session(self, provider, native_id, **_kwargs):
        self.resumed.append(native_id)
        if self.busy:
            self.busy -= 1
            raise NativeSessionBusyError("Another Codex client is using this session.")
        return SimpleNamespace(id="task-1", provider=provider)

    async def enable_questions(self, _session_id):
        pass

    def pending_questions(self, _session_id):
        return list(self.questions)

    async def prompt(self, session_id, prompt, *, on_event, **_kwargs):
        self.prompts.append(prompt)
        self.store.append_event(space="productivity", project="workspace",
                                session_id=session_id, event_type="user_message",
                                actor="agent", content=prompt)
        return SimpleNamespace(response="done", status="completed", error=None)


def test_an_idle_codex_session_is_let_go_and_resumed_unchanged(tmp_path, monkeypatch):
    monkeypatch.setattr("cleo.desktop.service.create_git_checkpoint", lambda *_a: None)
    monkeypatch.setattr("cleo.desktop.service.read_git_diff", lambda _cwd: None)

    async def scenario():
        service = _service(tmp_path)
        adapter = CountingAdapter(service.store)
        service._adapter_instance = adapter
        task = _task(service, tmp_path)
        manifest = service.store.load_manifest(task)
        await service._ensure_productivity_session(manifest)
        # Waiting on an answer keeps the session.
        adapter.questions = [{"id": "q1"}]
        assert await service.release_idle_sessions() == {"released": []}
        adapter.questions = []
        # A running turn keeps it too.
        service._runs.start(task, asyncio.current_task(), "run-1")
        assert await service.release_idle_sessions() == {"released": []}
        service._runs.finish(task)
        assert await service.release_idle_sessions() == {"released": [task]}
        assert adapter.closed == [task] and task not in service._productivity_sessions
        # The next send resumes the same native session.
        await service._ensure_productivity_session(service.store.load_manifest(task))
        assert adapter.resumed == ["thread-1", "thread-1"]
        assert service.store.load_manifest(task)["native_session_id"] == "thread-1"

    asyncio.run(scenario())


def test_a_turn_end_schedules_the_release_of_its_codex_session(tmp_path, monkeypatch):
    monkeypatch.setattr("cleo.desktop.service.create_git_checkpoint", lambda *_a: None)
    monkeypatch.setattr("cleo.desktop.service.read_git_diff", lambda _cwd: None)
    monkeypatch.setattr("cleo.desktop.service.IDLE_RELEASE_SECONDS", 0)

    async def scenario():
        service = _service(tmp_path)
        adapter = CountingAdapter(service.store)
        service._adapter_instance = adapter
        task = _task(service, tmp_path)
        events = []

        async def emit(event):
            events.append(event)

        await service.stream_turn(thread_id=task, prompt="first", attachments=[], emit=emit)
        for _ in range(20):
            await asyncio.sleep(0)
        assert adapter.closed == [task]
        assert any(event["type"] == "done" for event in events)

    asyncio.run(scenario())


def test_a_held_session_is_reported_and_the_retry_sends_the_message_once(tmp_path, monkeypatch):
    monkeypatch.setattr("cleo.desktop.service.create_git_checkpoint", lambda *_a: None)
    monkeypatch.setattr("cleo.desktop.service.read_git_diff", lambda _cwd: None)

    async def scenario():
        service = _service(tmp_path)
        adapter = CountingAdapter(service.store, busy=1)
        service._adapter_instance = adapter
        task = _task(service, tmp_path)

        async def emit(_event):
            pass

        with pytest.raises(NativeSessionBusyError):
            await service.stream_turn(thread_id=task, prompt="ship it", attachments=[],
                                      emit=emit)
        # Nothing reached the harness or the task's log; the run lock is free for the retry.
        assert adapter.prompts == []
        assert not any(event["type"] == "user_message"
                       for event in service.store.read_events(task))
        assert service._runs.unfinished(task) is None
        await service.stream_turn(thread_id=task, prompt="ship it", attachments=[], emit=emit)
        assert adapter.prompts == ["ship it"]
        assert adapter.resumed == ["thread-1", "thread-1"]
        assert [event["content"] for event in service.store.read_events(task)
                if event["type"] == "user_message"] == ["ship it"]

    asyncio.run(scenario())


def _real_adapter(service, turns):
    provider = CodexProvider("model")

    async def read_native_turns(_native_id):
        return tuple(turns)

    provider.read_native_turns = read_native_turns
    adapter = AgentAdapter(service.settings.active_directory_profile.root_path,
                           session_store=service.store)
    adapter.register(provider)
    return adapter


def _cleo_turn(service, task, turn_key, prompt, native_turn_id):
    service.store.append_events(space="productivity", project="workspace", session_id=task,
                                events=[
        {"id": turn_key, "type": "user_message", "actor": "agent", "content": prompt},
        {"id": f"{turn_key}:answer", "type": "assistant_message", "actor": "codex",
         "content": f"answer to {prompt}"},
        {"type": "session_completed", "actor": "system",
         "data": {"turn_id": turn_key, "native_turn_id": native_turn_id}},
    ])


def _conversation(thread):
    return [(item.get("role") or item["type"], item.get("content") or item.get("command"))
            for item in thread["items"] if item["type"] in {"message", "tool"}]


def test_turns_run_in_another_client_appear_once_in_native_order(tmp_path):
    async def scenario():
        service = _service(tmp_path)
        task = _task(service, tmp_path)
        _cleo_turn(service, task, "turn-a", "from cleo", "n1")
        turns = [
            native_turn("n1", "from cleo", "answer to from cleo", client_id="turn-a"),
            native_turn("n2", "from codex", "codex answer", tools=("ls",)),
            native_turn("n3", "still running", "", status="inProgress"),
        ]
        service._adapter_instance = _real_adapter(service, turns)
        assert await service.sync_native_history(thread_id=task) == {"imported": 1}
        # Refreshing again adds nothing.
        assert await service.sync_native_history(thread_id=task) == {"imported": 0}
        turns[2] = native_turn("n3", "still running", "finished")
        assert await service.sync_native_history(thread_id=task) == {"imported": 1}
        assert await service.sync_native_history(thread_id=task) == {"imported": 0}
        thread = await service.load_thread(thread_id=task)
        assert _conversation(thread) == [
            ("user", "from cleo"), ("assistant", "answer to from cleo"),
            ("user", "from codex"), ("tool", "ls"), ("assistant", "codex answer"),
            ("user", "still running"), ("assistant", "finished"),
        ]
        imported = [event for event in service.store.read_events(task)
                    if (event.get("data") or {}).get("imported_from") == "codex"
                    and event["type"] == "user_message"]
        assert [event["data"]["native_turn_id"] for event in imported] == ["n2", "n3"]

    asyncio.run(scenario())


def test_a_cleo_message_found_by_its_id_is_never_imported_back(tmp_path):
    """A Cleo turn whose native id was not logged (its acknowledgement was lost) still counts
    as the task's own through the id the message carried."""
    async def scenario():
        service = _service(tmp_path)
        task = _task(service, tmp_path)
        service.store.append_events(space="productivity", project="workspace",
                                    session_id=task, events=[
            {"id": "turn-a", "type": "user_message", "actor": "agent", "content": "hi"},
            {"type": "session_failed", "actor": "system", "data": {"turn_id": "turn-a"}},
        ])
        turns = [native_turn("n1", "hi", "hello", client_id="turn-a"),
                 native_turn("n2", "elsewhere", "ok")]
        service._adapter_instance = _real_adapter(service, turns)
        assert await service.sync_native_history(thread_id=task) == {"imported": 1}
        users = [event["content"] for event in service.store.read_events(task)
                 if event["type"] == "user_message"]
        assert users == ["hi", "elsewhere"]

    asyncio.run(scenario())


def test_a_task_from_before_sync_anchors_instead_of_copying_its_own_turns(tmp_path):
    async def scenario():
        service = _service(tmp_path)
        task = _task(service, tmp_path)
        # An older Cleo logged neither native turn ids nor message ids.
        service.store.append_events(space="productivity", project="workspace",
                                    session_id=task, events=[
            {"id": "turn-old", "type": "user_message", "actor": "agent", "content": "old"},
        ])
        turns = [native_turn("n1", "old", "old answer")]
        service._adapter_instance = _real_adapter(service, turns)
        assert await service.sync_native_history(thread_id=task) == {"imported": 0}
        assert service.store.load_manifest(task)["native_history_mark"] == "n1"
        turns.append(native_turn("n2", "new elsewhere", "ok"))
        assert await service.sync_native_history(thread_id=task) == {"imported": 1}
        users = [event["content"] for event in service.store.read_events(task)
                 if event["type"] == "user_message"]
        assert users == ["old", "new elsewhere"]

    asyncio.run(scenario())


def test_history_sync_waits_while_the_task_runs_here(tmp_path):
    async def scenario():
        service = _service(tmp_path)
        task = _task(service, tmp_path)

        class Unused(FakeProviderMetadata):
            async def sync_native_history(self, *_args):
                pytest.fail("a running task's history must not change under it")

        service._adapter_instance = Unused()
        service._runs.start(task, asyncio.current_task(), "run-1")
        assert await service.sync_native_history(thread_id=task) == {"imported": 0}

    asyncio.run(scenario())


def test_history_is_read_only_when_cleo_did_not_hold_the_session(tmp_path, monkeypatch):
    """While Cleo holds a Codex session nobody else can add turns to it, so neither a send on
    the open session nor coming back to the window reads the native history."""
    monkeypatch.setattr("cleo.desktop.service.create_git_checkpoint", lambda *_a: None)
    monkeypatch.setattr("cleo.desktop.service.read_git_diff", lambda _cwd: None)

    async def scenario():
        service = _service(tmp_path)
        adapter = CountingAdapter(service.store)
        synced = []

        async def sync_native_history(provider, session_id):
            synced.append(session_id)
            return 0

        adapter.sync_native_history = sync_native_history
        service._adapter_instance = adapter
        task = _task(service, tmp_path)

        async def emit(_event):
            pass

        await service.stream_turn(thread_id=task, prompt="one", attachments=[], emit=emit)
        assert synced == [task]
        await service.stream_turn(thread_id=task, prompt="two", attachments=[], emit=emit)
        assert await service.sync_native_history(thread_id=task) == {"imported": 0}
        assert synced == [task]
        await service.release_idle_sessions()
        assert await service.sync_native_history(thread_id=task) == {"imported": 0}
        assert synced == [task, task]

    asyncio.run(scenario())
