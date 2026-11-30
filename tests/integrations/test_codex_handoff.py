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
from cleo.harnesses.provider import NativeSessionBusyError, SubmissionUncertainError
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
    ([native_turn("n0", "older", "ok")], False),
    (None, None),
])
def test_a_lost_acknowledgement_is_checked_against_the_saved_history(saved, submitted):
    async def exercise():
        calls = []
        provider = CodexProvider("model")
        _runtime(provider, TurnClient(calls, lose_answer=True))

        async def read_native_turns(_thread_id):
            if saved is None:
                raise OSError("history unreadable")
            return tuple(saved)

        provider.read_native_turns = read_native_turns
        provider.tag_next_turn("thread-1", "turn-abc")
        with pytest.raises(SubmissionUncertainError) as raised:
            await provider.prompt("thread-1", "do it")
        assert raised.value.submitted is submitted
        assert raised.value.native_turn_id == ("n1" if submitted else None)
        # turn/start went out once; nothing was resent while checking.
        assert [call[0] for call in calls if isinstance(call, tuple)] == ["turn/start"]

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
