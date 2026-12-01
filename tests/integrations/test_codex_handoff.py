"""Codex session handoff between Cleo and another native client (#210).

Codex lets one process write a session at a time. These tests pin what Cleo does around
that lock: reading never resumes, a held lock is reported before anything is submitted,
each message carries an id the native history keeps, and a lost acknowledgement is checked
against that history instead of being resent.
"""

import asyncio
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest
from openai_codex.errors import JsonRpcError, TransportClosedError

from cleo.harnesses import AgentAdapter
from cleo.harnesses.control import SessionOptions
from cleo.harnesses.provider import (
    NativeSessionBusyError,
    SubmissionUncertainError,
    TurnRejectedError,
)
from cleo.integrations.harnesses.codex import CodexProvider, writer_busy

WRITER_HELD = JsonRpcError(-32600, "thread thread-1 already has an active writer")


class Dumped:
    def __init__(self, data):
        self.data = data

    def model_dump(self, **_options):
        return self.data


def native_turn(turn_id, prompt, answer, *, status="completed", client_id=None, tools=()):
    items = [{"type": "userMessage", "id": f"{turn_id}-u", "content": [
        {"type": "text", "text": prompt}], **({"clientId": client_id} if client_id else {})}]
    items += [{"type": "commandExecution", "id": f"{turn_id}-{name}", "command": name,
               "status": "completed", "aggregatedOutput": "ok"} for name in tools]
    items.append({"type": "agentMessage", "id": f"{turn_id}-a", "text": answer,
                  "phase": "final_answer"})
    return {"id": turn_id, "status": status, "items": items}


class ReadOnlyClient:
    """A temporary client that may read but must never resume."""

    def __init__(self, calls, turns):
        self.calls = calls
        self._client = SimpleNamespace(thread_read=self.thread_read)
        self.turns = turns

    async def __aenter__(self):
        return self

    async def __aexit__(self, *_exc):
        self.calls.append("close")

    async def thread_resume(self, *_args, **_kwargs):
        pytest.fail("reading a native session must not take its writer")

    async def thread_read(self, thread_id, include_turns=False):
        self.calls.append(("read", thread_id, include_turns))
        return SimpleNamespace(thread=SimpleNamespace(
            model_dump=lambda **_: {"id": thread_id, "preview": ""},
            turns=[Dumped(turn) for turn in self.turns],
        ))


def test_writer_lock_conflict_is_recognized_only_for_the_native_message():
    assert writer_busy(WRITER_HELD)
    assert not writer_busy(JsonRpcError(-32600, "no rollout found for thread id x"))
    assert not writer_busy(JsonRpcError(-32000, "already has an active writer"))
    assert not writer_busy(RuntimeError("already has an active writer"))


def test_reading_native_history_never_resumes_the_session(monkeypatch):
    async def exercise():
        calls = []
        turns = [native_turn("t1", "hello", "hi")]
        monkeypatch.setattr(CodexProvider, "_client", staticmethod(
            lambda *_a, **_k: ReadOnlyClient(calls, turns)))
        monkeypatch.setattr("cleo.integrations.harness_migration.check_resume_migration",
                            lambda *_args: None)
        provider = CodexProvider("model")
        read = await provider.read_native_turns("thread-1")
        assert [turn["id"] for turn in read] == ["t1"]
        assert calls == [("read", "thread-1", True), "close"]

    asyncio.run(exercise())


def test_a_held_writer_is_reported_before_any_turn_is_submitted(tmp_path):
    async def exercise():
        closed = []

        class HeldClient:
            _client = SimpleNamespace(request=AsyncMock())

            async def __aenter__(self):
                return self

            async def close(self):
                closed.append(True)

            async def thread_resume(self, native_id, **_options):
                raise WRITER_HELD

        provider = CodexProvider("model")
        provider._client_with_approvals = lambda _broker, **_: HeldClient()
        adapter = AgentAdapter(tmp_path)
        adapter.register(provider)
        with pytest.raises(NativeSessionBusyError):
            await adapter.resume_session("codex", "thread-1")
        # The client is closed, no draft thread replaces the busy one, nothing was logged.
        assert closed == [True]
        assert provider._sessions == {}

    asyncio.run(exercise())


class TurnClient:
    """A connected runtime whose ``turn/start`` either works or loses its answer."""

    def __init__(self, calls, *, lose_answer=False):
        self.calls = calls
        self.lose_answer = lose_answer
        self._client = SimpleNamespace(turn_start=self.turn_start)

    async def turn_start(self, thread_id, prompt, *, params):
        self.calls.append(("turn/start", thread_id, prompt, dict(params)))
        if self.lose_answer:
            raise TransportClosedError("app-server closed stdout")
        raise AssertionError("stop after recording the request")

    async def close(self):
        self.calls.append("close")


def _runtime(provider, client, thread_id="thread-1"):
    from cleo.integrations.harnesses.codex import _CodexRuntime

    runtime = _CodexRuntime(client, SimpleNamespace(id=thread_id, turn=None))
    provider._sessions[thread_id] = runtime
    return runtime


@pytest.mark.parametrize("approval_mode", ["user", "deny_all"])
def test_each_cleo_message_carries_its_id_to_codex(approval_mode):
    async def exercise():
        calls = []
        provider = CodexProvider("model")
        runtime = _runtime(provider, TurnClient(calls))
        runtime.options = SessionOptions(approval_mode=approval_mode)
        provider.tag_next_turn("thread-1", "turn-abc")
        with pytest.raises(AssertionError, match="stop after"):
            await provider.prompt("thread-1", "do it")
        (_, thread_id, _prompt, params), *_ = calls
        assert thread_id == "thread-1"
        assert params["clientUserMessageId"] == "turn-abc"
        # The id names one message only.
        assert runtime.next_client_message_id is None

    asyncio.run(exercise())


@pytest.mark.parametrize("saved,submitted", [
    ([native_turn("n1", "do it", "", status="inProgress", client_id="turn-abc")], True),
    # Not saved yet is not "not delivered": the app-server that took it may still save it.
    ([native_turn("n0", "older", "ok")], None),
    (None, None),
])
def test_a_lost_acknowledgement_is_checked_against_the_saved_history(saved, submitted,
                                                                     monkeypatch):
    async def exercise():
        calls = []
        provider = CodexProvider("model")
        _runtime(provider, TurnClient(calls, lose_answer=True))
        reads = []
        monkeypatch.setattr("cleo.integrations.harness_migration.check_resume_migration",
                            lambda *_args: None)
        if saved is None:
            def broken(*_args, **_kwargs):
                raise OSError("history unreadable")
            monkeypatch.setattr(CodexProvider, "_client", staticmethod(broken))
        else:
            # The broken connection is not asked; a new client reads the saved history.
            monkeypatch.setattr(CodexProvider, "_client", staticmethod(
                lambda *_a, **_k: ReadOnlyClient(reads, saved)))
        provider.tag_next_turn("thread-1", "turn-abc")
        with pytest.raises(SubmissionUncertainError) as raised:
            await provider.prompt("thread-1", "do it")
        assert raised.value.submitted is submitted
        assert raised.value.native_turn_id == ("n1" if submitted else None)
        assert reads == ([] if saved is None else [("read", "thread-1", True), "close"])
        # turn/start went out once; nothing was resent while checking.
        assert [call[0] for call in calls if isinstance(call, tuple)] == ["turn/start"]

    asyncio.run(exercise())


@pytest.mark.parametrize("lost,connected", [
    (TimeoutError("turn/start timed out"), True),
    (TransportClosedError("app-server closed stdout"), False),
    (BrokenPipeError("stdin closed"), False),
])
def test_a_turn_taken_and_still_running_is_told_apart_from_a_closed_connection(
        lost, connected, monkeypatch):
    """Only a late answer leaves the app-server reachable; the caller then lets it finish the
    turn instead of stopping it."""
    async def exercise():
        provider = CodexProvider("model")

        class Losing(TurnClient):
            async def turn_start(self, thread_id, prompt, *, params):
                raise lost

        _runtime(provider, Losing([]))
        monkeypatch.setattr("cleo.integrations.harness_migration.check_resume_migration",
                            lambda *_args: None)
        saved = [native_turn("n1", "do it", "", status="inProgress", client_id="turn-abc")]
        monkeypatch.setattr(CodexProvider, "_client", staticmethod(
            lambda *_a, **_k: ReadOnlyClient([], saved)))
        provider.tag_next_turn("thread-1", "turn-abc")
        with pytest.raises(SubmissionUncertainError) as raised:
            await provider.prompt("thread-1", "do it")
        assert raised.value.submitted is True and raised.value.running is True
        assert raised.value.connected is connected

    asyncio.run(exercise())


def test_a_thread_not_sent_to_yet_has_no_turns_to_read():
    """Found on a real machine: a new task let go before its first message is opened as a new
    thread, and the app-server cannot read a thread with nothing saved (``thread not loaded``).
    Its history is empty; the first message must not fail on that read."""
    async def exercise():
        provider = CodexProvider("model")
        reads = []

        async def thread_read(thread_id, include_turns=False):
            reads.append(thread_id)
            raise JsonRpcError(-32600, f"thread not loaded: {thread_id}")

        client = SimpleNamespace(_client=SimpleNamespace(thread_read=thread_read))
        runtime = _runtime(provider, client)
        assert await provider.read_native_turns("thread-1") == () and reads == []
        # Once a turn has started (or for a resumed thread) the saved history is read.
        runtime.has_started_turn = True
        with pytest.raises(JsonRpcError):
            await provider.read_native_turns("thread-1")
        assert reads == ["thread-1"]

    asyncio.run(exercise())


def test_a_refused_turn_is_reported_as_not_started():
    async def exercise():
        provider = CodexProvider("model")

        class Refusing(TurnClient):
            async def turn_start(self, thread_id, prompt, *, params):
                self.calls.append(("turn/start", thread_id))
                raise JsonRpcError(-32602, "invalid input")

        _runtime(provider, Refusing([]))
        provider.tag_next_turn("thread-1", "turn-abc")
        with pytest.raises(TurnRejectedError):
            await provider.prompt("thread-1", "do it")

    asyncio.run(exercise())


def test_saved_native_turns_read_like_live_ones():
    provider = CodexProvider("model")
    running = native_turn("t9", "later", "", status="inProgress")
    assert provider.native_turn_events(running) is None
    record = provider.native_turn_events(native_turn(
        "t1", "list files", "two files", client_id="turn-x", tools=("ls",),
    ))
    assert record["id"] == "t1" and record["status"] == "completed"
    assert record["prompt"] == "list files" and record["client_id"] == "turn-x"
    assert record["response"] == "two files"
    assert [event.type for event in record["events"]] == ["tool_call", "tool_result"]


def test_input_added_during_a_native_turn_is_kept_in_order():
    provider = CodexProvider("model")
    turn = native_turn("t1", "start", "done", tools=("ls",))
    turn["items"].insert(2, {"type": "userMessage", "id": "t1-u2", "clientId": "other",
                             "content": [{"type": "text", "text": "also check tests"}]})
    record = provider.native_turn_events(turn)
    assert record["prompt"] == "start"
    assert [(entry["kind"], entry["id"]) for entry in record["entries"]] == [
        ("event", "t1-ls"), ("event", "t1-ls"), ("input", "t1-u2")]
    assert record["entries"][2]["text"] == "also check tests"


class OpeningClient:
    """Counts app-servers and thread opens; resume and start use whichever path applies."""

    def __init__(self, log, approval_mode):
        self.log = log
        log.append(("spawn", approval_mode))
        self._client = SimpleNamespace(
            request=AsyncMock(return_value=SimpleNamespace(requirements=None)),
            thread_resume=self.raw_open, thread_start=self.raw_open)

    async def __aenter__(self):
        return self

    async def _ensure_initialized(self):
        pass

    async def close(self):
        self.log.append(("close",))

    async def raw_open(self, *args):
        thread_id, params = (args if len(args) == 2 else ("new", args[0]))
        self.log.append(("open", params.get("approvalPolicy")))
        return SimpleNamespace(thread=SimpleNamespace(id=thread_id))

    async def thread_resume(self, native_id, **options):
        self.log.append(("open", options.get("approval_mode")))
        return SimpleNamespace(id=native_id)

    async def thread_start(self, **options):
        self.log.append(("open", options.get("approval_mode")))
        return SimpleNamespace(id="new")


def test_a_saved_approval_mode_opens_the_session_once(tmp_path):
    """A task saved with "you approve" used to resume with the default mode and then reconnect
    (a second app-server and a second wait for Cleo's MCP servers)."""
    from cleo.integrations.harnesses.memory import MemoryMcp

    async def exercise():
        log = []
        memory = MemoryMcp(tmp_path / "memory", None,
                           computer_config_path=tmp_path / "computer-use.json")
        provider = CodexProvider("model", memory_mcp=memory)
        provider._client_with_approvals = lambda _broker, approval_mode=None, **_: OpeningClient(
            log, approval_mode)
        adapter = AgentAdapter(tmp_path)
        adapter.register(provider)
        created = await adapter.create_session("codex", options=SessionOptions(
            approval_mode="user", sandbox="workspace-write"))
        await adapter.update_session_options(created.id, approval_mode="user",
                                             sandbox="workspace-write")
        assert [entry[0] for entry in log] == ["spawn", "open"]
        await adapter.close(created.id)
        log.clear()
        resumed = AgentAdapter(tmp_path, session_store=adapter._store)
        resumed.register(provider)
        await resumed.resume_session("codex", created.native_session_id)
        assert log == [("spawn", "user"), ("open", "on-request")]
        assert resumed.session_options(created.id).approval_mode == "user"

    asyncio.run(exercise())


class AppServer:
    """A process stand-in: ``stubborn`` ignores terminate (but not kill), ``undying`` all."""

    def __init__(self, *, stubborn=False, undying=False):
        self.alive, self.stubborn, self.undying = True, stubborn, undying
        self.calls = []
        self.stdin = SimpleNamespace(close=self._broken_pipe)

    def _broken_pipe(self):
        raise BrokenPipeError("stdin closed")

    def poll(self):
        return None if self.alive else 0

    def wait(self, timeout=None):
        if self.alive:
            raise TimeoutError("still running")

    def terminate(self):
        self.calls.append("terminate")
        if not (self.stubborn or self.undying):
            self.alive = False

    def kill(self):
        self.calls.append("kill")
        if not self.undying:
            self.alive = False


def _sdk_client(process):
    """The installed SDK's own close (it forgets the process before stopping it)."""
    from openai_codex.client import CodexClient

    sync = CodexClient.__new__(CodexClient)
    sync._proc = process
    sync._runtime_version = sync._checkout_capabilities = None
    sync._stderr_thread = sync._reader_thread = None

    class Client:
        _client = SimpleNamespace(_sync=sync)

        async def close(self):
            await asyncio.to_thread(sync.close)

    return Client()


@pytest.mark.parametrize("stubborn", [False, True])
def test_closing_makes_sure_the_app_server_exited(stubborn):
    """The SDK drops its process handle first; a broken stdin then skips its terminate. Cleo
    still stops the process before it forgets the session."""
    async def exercise():
        provider = CodexProvider("model")
        process = AppServer(stubborn=stubborn)
        _runtime(provider, _sdk_client(process))
        await provider.close("thread-1")
        assert not process.alive and "thread-1" not in provider._sessions
        assert process.calls == (["terminate", "kill"] if stubborn else ["terminate"])

    asyncio.run(exercise())


def test_an_app_server_that_will_not_exit_keeps_the_session_for_another_try():
    async def exercise():
        provider = CodexProvider("model")
        process = AppServer(undying=True)
        runtime = _runtime(provider, _sdk_client(process))
        with pytest.raises(RuntimeError, match="still running"):
            await provider.close("thread-1")
        assert provider._sessions["thread-1"] is runtime
        # The SDK forgot the process; Cleo kept it and tries again.
        process.undying = False
        await provider.close("thread-1")
        assert not process.alive and "thread-1" not in provider._sessions

    asyncio.run(exercise())


def test_claude_failing_to_reconnect_before_sending_reports_nothing_sent():
    from cleo.integrations.harnesses.claude import ClaudeProvider, _ClaudeRuntime

    async def exercise():
        provider = ClaudeProvider("model")
        runtime = _ClaudeRuntime(client=None, options=SessionOptions(), cwd=".",
                                 needs_reconnect=True)
        provider._sessions["s"] = runtime

        async def reconnect(*_args):
            raise OSError("claude CLI did not start")

        provider._reconnect_runtime = reconnect
        with pytest.raises(TurnRejectedError):
            await provider.prompt("s", "hello")

    asyncio.run(exercise())
