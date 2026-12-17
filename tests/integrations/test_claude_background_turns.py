"""A Claude turn outlives its first ResultMessage while native background tasks still run.

The frame sequences below mirror what Claude Code 2.1.310 / claude-agent-sdk 0.2.174 emitted
in a real run for ``Bash(run_in_background=True)``: a stage result, then ``task_updated`` /
``task_notification`` / ``background_tasks_changed`` frames, then a second ``init`` and the
wake-up turn whose result carries ``origin.kind == "task-notification"``.
"""

import asyncio
from dataclasses import replace
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest
from claude_agent_sdk import (
    AssistantMessage,
    PermissionResultAllow,
    ResultMessage,
    SystemMessage,
    TextBlock,
    ToolResultBlock,
    ToolUseBlock,
    UserMessage,
)

from cleo.desktop.projection import timeline_from_events
from cleo.harnesses.control import SessionOptions
from cleo.harnesses.service import AgentService
from cleo.integrations.harnesses.claude import (
    BACKGROUND_WAIT_ENV,
    ClaudeProvider,
    _ClaudeRuntime,
)
from cleo.sessions.store import SessionStore

TASK = {"task_id": "bg-1", "run_id": "run-1", "task_type": "local_bash",
        "description": "Sleep then echo"}


def _result(text, **extra):
    return ResultMessage(subtype="success", duration_ms=1, duration_api_ms=1, is_error=False,
                         num_turns=1, session_id="native", result=text, **extra)


def _system(subtype, **data):
    return SystemMessage(subtype=subtype, data={"type": "system", "subtype": subtype, **data})


def stage_one():
    return [
        AssistantMessage(content=[ToolUseBlock(id="tool-1", name="Bash", input={
            "command": "sleep 8 && echo BG_DONE", "run_in_background": True})], model="test"),
        _system("background_tasks_changed", tasks=[TASK]),
        _system("task_started", **TASK, tool_use_id="tool-1", is_backgrounded=True),
        UserMessage(content=[ToolResultBlock(
            tool_use_id="tool-1", content="Command running in background with ID: bg-1")]),
        AssistantMessage(content=[TextBlock(text="STAGE1: started")], model="test"),
        _result("STAGE1: started"),
    ]


def wake_up():
    return [
        _system("task_updated", task_id="bg-1", run_id="run-1", patch={"status": "completed"}),
        _system("task_notification", task_id="bg-1", run_id="run-1", tool_use_id="tool-1",
                status="completed", output_file="bg-1.output",
                summary='Background command "Sleep then echo" completed'),
        _system("background_tasks_changed", tasks=[]),
        _system("init", session_id="native"),
        AssistantMessage(content=[TextBlock(text="STAGE2: BG_DONE")], model="test"),
        _result("STAGE2: BG_DONE"),
    ]


class Client:
    """SDK client fake: sections of frames, optionally holding the stream open between them."""

    def __init__(self, *sections, hold_after_first=False):
        self.sections = sections
        self.hold_after_first = hold_after_first
        self.queries = []
        self.disconnected = 0
        self.interrupted = 0
        self.closed = asyncio.Event()
        self.holding = asyncio.Event()

    async def query(self, prompt):
        self.queries.append(prompt)

    async def interrupt(self):
        self.interrupted += 1

    async def disconnect(self):
        self.disconnected += 1
        self.closed.set()

    async def receive_messages(self):
        for index, section in enumerate(self.sections):
            for frame in section:
                if self.closed.is_set():
                    return
                yield frame
            if index == 0 and self.hold_after_first:
                self.holding.set()
                await self.closed.wait()
                return


def _provider(client, cwd="."):
    provider = ClaudeProvider()
    provider._sessions["s"] = _ClaudeRuntime(client, SessionOptions(), cwd)
    return provider, provider._sessions["s"]


def test_background_wake_up_turn_belongs_to_the_same_prompt():
    client = Client(stage_one(), wake_up())
    provider, runtime = _provider(client)
    received = []

    turn = asyncio.run(provider.prompt("s", "run it", received.append))

    assert client.queries == ["run it"], "the wake-up turn needs no second user prompt"
    assert turn.status == "completed"
    assert turn.response == "STAGE2: BG_DONE"
    assert received.pop(0).type == "runtime_turn_started"
    assert [event.type for event in received] == [
        "tool_call", "tool_call", "tool_result", "agent_message",
        "status", "tool_result", "agent_message",
    ]
    assert [event.text for event in received if event.type == "agent_message"] == [
        "STAGE1: started", "STAGE2: BG_DONE",
    ]
    background_call = received[1].data
    assert background_call["id"] == "bg-1"
    assert background_call["input"] == "Sleep then echo"
    assert background_call["provider_event_type"] == "task_started"
    stage = received[4].data
    assert stage["provider_event_type"] == "claude/stage_completed"
    assert stage["payload"]["stage"] == 1
    assert stage["payload"]["result"] == "STAGE1: started"
    assert stage["payload"]["tasks"][0]["id"] == "bg-1"
    finished = received[5].data
    assert finished["tool_use_id"] == "bg-1"
    assert finished["status"] == "completed"
    assert "completed" in finished["output"]
    assert turn.events == tuple(received)
    assert client.disconnected == 0
    assert not runtime.needs_reconnect
    assert not runtime.background and not runtime.waiting


def test_plain_turn_still_ends_at_its_first_result():
    client = Client([AssistantMessage(content=[TextBlock(text="done")], model="test"),
                     _result("done")])
    provider, runtime = _provider(client)

    turn = asyncio.run(provider.prompt("s", "hello"))

    assert turn.status == "completed" and turn.response == "done"
    assert client.disconnected == 0 and not runtime.needs_reconnect


def test_cancel_while_waiting_ends_the_turn_and_drops_the_stream():
    async def scenario():
        client = Client(stage_one(), hold_after_first=True)
        provider, runtime = _provider(client)
        received = []
        task = asyncio.create_task(provider.prompt("s", "run it", received.append))
        await asyncio.wait_for(client.holding.wait(), 1)
        assert runtime.waiting and runtime.background

        await provider.cancel("s")
        turn = await asyncio.wait_for(task, 1)

        assert turn.status == "cancelled" and turn.response is None
        assert client.interrupted == 0, "nothing was running; only the idle stream was dropped"
        assert client.disconnected == 1
        assert runtime.needs_reconnect, "a later prompt must not read the pending wake-up"
        assert [event.type for event in received[-2:]] == ["tool_result", "status"]
        assert received[-2].data["tool_use_id"] == "bg-1"
        assert received[-2].data["status"] == "failed"
        assert received[-1].data["provider_event_type"] == "claude/background_abandoned"
        assert not runtime.active

    asyncio.run(scenario())


def test_cancel_during_the_wake_up_turn_still_interrupts(monkeypatch):
    async def scenario():
        started = asyncio.Event()

        class Live(Client):
            async def receive_messages(self):
                for frame in stage_one():
                    yield frame
                yield _system("task_notification", task_id="bg-1", run_id="run-1",
                              status="completed", output_file="f", summary="done")
                yield _system("init", session_id="native")
                yield AssistantMessage(content=[TextBlock(text="working...")], model="test")
                started.set()
                await self.closed.wait()
                yield _result("Stopped", stop_reason="cancelled")

        client = Live()
        provider, runtime = _provider(client)

        async def interrupt():
            client.interrupted += 1
            client.closed.set()

        client.interrupt = interrupt
        task = asyncio.create_task(provider.prompt("s", "run it"))
        await asyncio.wait_for(started.wait(), 1)
        assert not runtime.waiting
        await provider.cancel("s")
        turn = await asyncio.wait_for(task, 1)
        assert turn.status == "cancelled"
        assert client.interrupted == 1

    asyncio.run(scenario())


def test_wait_ceiling_timeout_fails_the_turn_instead_of_passing_the_stage_off_as_final(monkeypatch):
    monkeypatch.setenv(BACKGROUND_WAIT_ENV, "0.2")
    client = Client(stage_one(), hold_after_first=True)
    provider, runtime = _provider(client)
    received = []

    turn = asyncio.run(asyncio.wait_for(provider.prompt("s", "run it", received.append), 3))

    assert turn.status == "failed", "the final reply never came; the stage reply is not it"
    assert turn.response is None
    assert turn.error and "0" in turn.error
    assert client.disconnected == 1 and runtime.needs_reconnect
    assert [event.type for event in received[-2:]] == ["tool_result", "status"]
    assert received[-2].data["tool_use_id"] == "bg-1" and received[-2].data["status"] == "failed"
    assert received[-1].data["provider_event_type"] == "claude/background_abandoned"
    assert received[-1].text == turn.error


def test_waiting_disabled_returns_the_stage_reply_and_drops_the_stream(monkeypatch):
    """``0`` is an explicit opt-out: the user asked not to wait, so the stage reply is the reply."""
    monkeypatch.setenv(BACKGROUND_WAIT_ENV, "0")
    client = Client(stage_one(), hold_after_first=True)
    provider, runtime = _provider(client)
    received = []

    turn = asyncio.run(asyncio.wait_for(provider.prompt("s", "run it", received.append), 3))

    assert turn.status == "completed" and turn.response == "STAGE1: started"
    assert client.disconnected == 1 and runtime.needs_reconnect
    assert received[-1].data["provider_event_type"] == "claude/background_abandoned"


def test_questions_stay_answerable_in_the_wake_up_turn(tmp_path, monkeypatch):
    clients = []
    question = {"questions": [{"question": "Deploy where?", "options": [{"label": "staging"}]}]}

    class SdkClient(Client):
        def __init__(self, options):
            super().__init__()
            self.options = options
            self.answer = None
            clients.append(self)

        async def connect(self):
            pass

        async def receive_messages(self):
            for frame in stage_one():
                yield frame
            yield _system("task_notification", task_id="bg-1", run_id="run-1",
                          status="completed", output_file="f", summary="done")
            yield _system("init", session_id="native")
            yield AssistantMessage(content=[ToolUseBlock(
                id="ask", name="AskUserQuestion", input=question)], model="test")
            self.answer = await self.options.can_use_tool(
                "AskUserQuestion", question, SimpleNamespace(tool_use_id="ask"),
            )
            yield AssistantMessage(content=[TextBlock(text="FINAL: staging")], model="test")
            yield _result("FINAL: staging")

    monkeypatch.setattr("cleo.integrations.harnesses.claude.ClaudeSDKClient", SdkClient)

    async def scenario():
        provider = ClaudeProvider()
        session = await provider.create_session(str(tmp_path))
        await provider.enable_questions(session.id)
        events = asyncio.Queue()
        task = asyncio.create_task(provider.prompt(session.id, "deploy", events.put))
        request = None
        while request is None:
            event = await asyncio.wait_for(events.get(), 2)
            if event.type == "question_request":
                request = event
        assert not task.done(), "a question after a stage result must not end the turn"
        assert provider.pending_questions(session.id)[0]["id"] == request.data["id"]
        await provider.resolve_question(session.id, request.data["id"], {"0": ["staging"]})
        turn = await asyncio.wait_for(task, 2)
        assert turn.response == "FINAL: staging"
        assert isinstance(clients[0].answer, PermissionResultAllow)
        assert clients[0].answer.updated_input["answers"] == {"Deploy where?": "staging"}
        await provider.close(session.id)

    asyncio.run(scenario())


def test_service_persists_every_stage_once_in_arrival_order(tmp_path, monkeypatch):
    store = SessionStore(tmp_path / "memory")
    service = AgentService(tmp_path, session_store=store)
    provider = ClaudeProvider()
    client = Client(stage_one(), wake_up())
    monkeypatch.setattr(provider, "_connect", AsyncMock(
        return_value=_ClaudeRuntime(client, SessionOptions(), str(tmp_path)),
    ))
    service.register(provider)

    async def scenario():
        session = await service.create_session("claude", str(tmp_path))
        live = []
        result = await service.prompt(session.id, "run it", on_event=live.append)
        assert result.status == "completed" and result.response == "STAGE2: BG_DONE"
        events = store.read_events(session.id)
        # The final answer is re-recorded under the live message's timeline id (an upsert);
        # distinct timeline ids therefore tell stage replies apart.
        replies = {}
        for event in events:
            if event["type"] == "assistant_message":
                key = (event.get("data") or {}).get("timeline_id") or event["id"]
                replies.setdefault(key, event["content"])
        assert list(replies.values()) == [
            "STAGE1: started", "STAGE2: BG_DONE",
        ], "both stage replies are stored once each, in arrival order"
        assert [e["type"] for e in events if e["type"].startswith("session_")] == [
            "session_created", "session_running", "session_completed",
        ], "the stage boundary is not a session end"
        assert [e["type"] for e in events if e["type"] == "status"], "stage boundary persisted"
        turn_ids = {(e.get("data") or {}).get("turn_id") for e in events
                    if e["type"] in {"assistant_message", "tool_call", "tool_result", "status"}}
        turn_ids.discard(None)
        assert len(turn_ids) == 1, "the wake-up reply is attributed to the original prompt"
        items = timeline_from_events(events)
        assistant = [i["content"] for i in items if i["type"] == "message"
                     and i.get("role") == "assistant"]
        assert assistant == ["STAGE1: started", "STAGE2: BG_DONE"]
        background = [i for i in items if i["type"] == "tool" and i["name"] != "Bash"]
        assert len(background) == 1
        assert background[0]["status"] == "done"
        assert background[0]["command"] == "Sleep then echo"
        assert "completed" in background[0]["output"]
        assert store.load_manifest(session.id)["status"] == "completed"

    asyncio.run(scenario())


TASK_TWO = {"task_id": "bg-2", "run_id": "run-2", "task_type": "local_bash",
            "description": "Second sleep"}


def two_tasks_stage_one():
    return [
        AssistantMessage(content=[ToolUseBlock(id="tool-1", name="Bash", input={
            "command": "sleep 6 && echo ONE", "run_in_background": True})], model="test"),
        AssistantMessage(content=[ToolUseBlock(id="tool-2", name="Bash", input={
            "command": "sleep 6 && echo TWO", "run_in_background": True})], model="test"),
        _system("background_tasks_changed", tasks=[TASK]),
        _system("task_started", **TASK, tool_use_id="tool-1", is_backgrounded=True),
        _system("background_tasks_changed", tasks=[TASK, TASK_TWO]),
        _system("task_started", **TASK_TWO, tool_use_id="tool-2", is_backgrounded=True),
        AssistantMessage(content=[TextBlock(text="STAGE1: started")], model="test"),
        _result("STAGE1: started"),
    ]


def two_tasks_batched_wake_up():
    """Real CLI 2.1.310 frames: both completions are answered in one turn, so the first
    produces an empty ``num_turns: 0`` result and only the last carries the reply."""
    origin = {"kind": "task-notification", "producer": "session-task"}
    return [
        _system("task_updated", task_id="bg-1", run_id="run-1", patch={"status": "completed"}),
        _system("task_notification", task_id="bg-1", run_id="run-1", tool_use_id="tool-1",
                status="completed", output_file="one.output", summary="ONE completed"),
        _system("background_tasks_changed", tasks=[TASK_TWO]),
        _system("task_updated", task_id="bg-2", run_id="run-2", patch={"status": "completed"}),
        _system("task_notification", task_id="bg-2", run_id="run-2", tool_use_id="tool-2",
                status="completed", output_file="two.output", summary="TWO completed"),
        _system("background_tasks_changed", tasks=[]),
        _system("init", session_id="native"),
        ResultMessage(subtype="success", duration_ms=1, duration_api_ms=1, is_error=False,
                      num_turns=0, session_id="native", result="", stop_reason=None,
                      origin={**origin, "runId": "run-1"}),
        _system("init", session_id="native"),
        AssistantMessage(content=[TextBlock(text="NOTIFIED: ONE\nNOTIFIED: TWO\nFINAL: both done")],
                         model="test"),
        ResultMessage(subtype="success", duration_ms=1, duration_api_ms=1, is_error=False,
                      num_turns=1, session_id="native",
                      result="NOTIFIED: ONE\nNOTIFIED: TWO\nFINAL: both done",
                      origin={**origin, "runId": "run-2"}),
    ]


def test_batched_completions_wait_for_the_result_that_carries_the_reply():
    client = Client(two_tasks_stage_one(), two_tasks_batched_wake_up())
    provider, runtime = _provider(client)
    received = []

    turn = asyncio.run(asyncio.wait_for(provider.prompt("s", "run both", received.append), 3))

    assert turn.status == "completed"
    assert turn.response == "NOTIFIED: ONE\nNOTIFIED: TWO\nFINAL: both done", \
        "an empty num_turns=0 result must not end the turn while a reply is still owed"
    assert client.queries == ["run both"] and client.disconnected == 0
    stages = [e for e in received if e.type == "status"
              and e.data["provider_event_type"] == "claude/stage_completed"]
    assert len(stages) == 1, "empty batch results are bookkeeping, not reply stages"
    assert stages[0].data["payload"]["result"] == "STAGE1: started"
    finished = [e.data["tool_use_id"] for e in received if e.type == "tool_result"
                and e.data.get("provider_event_type") == "task_notification"]
    assert finished == ["bg-1", "bg-2"]
    assert [e.text for e in received if e.type == "agent_message"] == [
        "STAGE1: started", "NOTIFIED: ONE\nNOTIFIED: TWO\nFINAL: both done",
    ]
    assert runtime.owed_wakeups == 0 and not runtime.background


@pytest.mark.parametrize("control_usage,expected_calls,expected_total", [
    ({}, 2, 35),
    ({"input_tokens": 0, "output_tokens": 0}, 2, 35),
    ({"input_tokens": 1, "output_tokens": 0}, 3, 36),
])
def test_routing_usage_counts_background_inference_but_not_empty_control_results(
    control_usage, expected_calls, expected_total,
):
    """Purpose: Attribute stage usage without treating zero-activity notifications as calls.

    Input: Fake multi-stage native frames. Output: Reported tokens and meaningful call counts.
    """
    from cleo.runtime.task_usage import event_usage

    initial = two_tasks_stage_one()
    initial[-1] = replace(initial[-1], usage={"input_tokens": 10, "output_tokens": 2},
                          total_cost_usd=0.1, uuid="stage-one")
    final = two_tasks_batched_wake_up()
    final = [replace(frame, usage=control_usage, total_cost_usd=0, uuid="control")
             if isinstance(frame, ResultMessage) and frame.num_turns == 0 else frame
             for frame in final]
    final[-1] = replace(final[-1], usage={"input_tokens": 20, "output_tokens": 3},
                        total_cost_usd=0.2, uuid="stage-two")
    provider, _ = _provider(Client(initial, final))
    turn = asyncio.run(provider.prompt("s", "run both"))
    assert turn.status == "completed" and turn.response.endswith("FINAL: both done")
    totals = event_usage([{"type": "user_message"}, *[
        {"type": event.type, "data": event.data} for event in turn.events
    ]])
    assert totals["total"] == expected_total
    assert totals["reportedCalls"] == expected_calls


def test_ambient_tasks_never_hold_a_turn_open():
    ambient = {"task_id": "watch-1", "run_id": "run-w", "task_type": "local_bash",
               "description": "Live-update watcher", "ambient": True}
    client = Client([
        _system("background_tasks_changed", tasks=[ambient]),
        _system("task_started", **ambient, tool_use_id="tool-w", is_backgrounded=True),
        AssistantMessage(content=[TextBlock(text="plain answer")], model="test"),
        _result("plain answer"),
    ])
    provider, runtime = _provider(client)
    received = []

    turn = asyncio.run(asyncio.wait_for(provider.prompt("s", "hello", received.append), 1))

    assert turn.status == "completed" and turn.response == "plain answer"
    assert client.disconnected == 0 and not runtime.needs_reconnect
    assert [e.type for e in received] == ["runtime_turn_started", "agent_message"], (
        "ambient watchers are not tool items")


def test_stream_ending_inside_the_wake_up_turn_is_an_error_not_a_stale_success():
    client = Client(stage_one(), [
        _system("task_notification", task_id="bg-1", run_id="run-1", tool_use_id="tool-1",
                status="completed", output_file="f", summary="done"),
        _system("background_tasks_changed", tasks=[]),
        _system("init", session_id="native"),
        AssistantMessage(content=[TextBlock(text="working on the final reply")], model="test"),
        # The CLI dies here; no ResultMessage for the follow-up turn ever arrives.
    ])
    provider, runtime = _provider(client)

    with pytest.raises(RuntimeError, match="ResultMessage"):
        asyncio.run(asyncio.wait_for(provider.prompt("s", "run it"), 3))
    assert client.disconnected == 1 and runtime.needs_reconnect


def test_stream_ending_while_a_reply_is_owed_is_an_error():
    client = Client(stage_one(), [
        _system("task_notification", task_id="bg-1", run_id="run-1", tool_use_id="tool-1",
                status="completed", output_file="f", summary="done"),
        _system("background_tasks_changed", tasks=[]),
    ])
    provider, runtime = _provider(client)

    with pytest.raises(RuntimeError, match="still owed"):
        asyncio.run(asyncio.wait_for(provider.prompt("s", "run it"), 3))
    assert client.disconnected == 1 and runtime.needs_reconnect


def absorbed_notice(task=TASK, tool="tool-1"):
    """Frames of a completion that Claude reads inside the turn that is still running."""
    return [
        _system("task_updated", task_id=task["task_id"], run_id=task["run_id"],
                patch={"status": "completed"}),
        _system("task_notification", task_id=task["task_id"], run_id=task["run_id"],
                tool_use_id=tool, status="completed", output_file="f", summary="done"),
        _system("background_tasks_changed", tasks=[]),
    ]


def turn_that_absorbs_its_notices():
    """Issue #178: the task ends while the turn still works, so no wake-up turn follows."""
    return [
        *stage_one()[:4],
        *absorbed_notice(),
        AssistantMessage(content=[TextBlock(text="FINAL: BG_DONE")], model="test"),
        _result("FINAL: BG_DONE"),
    ]


def test_notice_absorbed_by_the_running_turn_ends_with_that_turn(monkeypatch):
    monkeypatch.setattr("cleo.integrations.harnesses.claude.ABSORBED_SETTLE_SECONDS", 0.2)
    client = Client(turn_that_absorbs_its_notices(), hold_after_first=True)
    provider, runtime = _provider(client)
    received = []

    turn = asyncio.run(asyncio.wait_for(provider.prompt("s", "run it", received.append), 2))

    assert turn.status == "completed" and turn.response == "FINAL: BG_DONE"
    assert client.disconnected == 0 and not runtime.needs_reconnect
    assert not [e for e in received if e.type == "status"], "no stage boundary was crossed"
    assert not runtime.active and not runtime.waiting
    assert runtime.absorbable_wakeups == 0 and runtime.owed_wakeups == 0


def test_notice_left_queued_when_the_turn_ends_still_gets_its_follow_up_reply(monkeypatch):
    monkeypatch.setattr("cleo.integrations.harnesses.claude.ABSORBED_SETTLE_SECONDS", 0.5)
    origin = {"kind": "task-notification", "producer": "session-task", "runId": "run-1"}
    client = Client([
        *stage_one()[:4],
        *absorbed_notice(),
        AssistantMessage(content=[TextBlock(text="STAGE1: started")], model="test"),
        _result("STAGE1: started"),
        _system("init", session_id="native"),
        AssistantMessage(content=[TextBlock(text="STAGE2: BG_DONE")], model="test"),
        _result("STAGE2: BG_DONE", origin=origin),
    ], hold_after_first=True)
    provider, runtime = _provider(client)
    received = []

    turn = asyncio.run(asyncio.wait_for(provider.prompt("s", "run it", received.append), 2))

    assert turn.status == "completed" and turn.response == "STAGE2: BG_DONE"
    assert [e.text for e in received if e.type == "agent_message"] == [
        "STAGE1: started", "STAGE2: BG_DONE",
    ]
    assert client.disconnected == 0 and not runtime.needs_reconnect


def test_cancel_inside_the_settle_window_keeps_the_finished_reply(monkeypatch):
    monkeypatch.setattr("cleo.integrations.harnesses.claude.ABSORBED_SETTLE_SECONDS", 30)

    async def scenario():
        client = Client(turn_that_absorbs_its_notices(), hold_after_first=True)
        provider, runtime = _provider(client)
        task = asyncio.create_task(provider.prompt("s", "run it"))
        await asyncio.wait_for(client.holding.wait(), 1)
        await provider.cancel("s")
        turn = await asyncio.wait_for(task, 1)
        assert turn.status == "completed" and turn.response == "FINAL: BG_DONE"
        assert runtime.needs_reconnect

    asyncio.run(scenario())


def _delta(kind, text):
    from claude_agent_sdk import StreamEvent

    field = "thinking" if kind == "thinking_delta" else "text"
    return StreamEvent(uuid="u", session_id="native", event={
        "type": "content_block_delta", "index": 0, "delta": {"type": kind, field: text}})


def streamed_turn():
    from claude_agent_sdk import ThinkingBlock

    return [
        _delta("thinking_delta", "plan "), _delta("thinking_delta", "first"),
        AssistantMessage(content=[ThinkingBlock(thinking="plan first", signature="s")],
                         model="test"),
        _delta("text_delta", "Hel"), _delta("text_delta", "lo"),
        AssistantMessage(content=[TextBlock(text="Hello")], model="test"),
        _result("Hello"),
    ]


def test_reply_and_thinking_stream_as_they_are_written():
    provider, _ = _provider(Client(streamed_turn()))
    received = []

    turn = asyncio.run(provider.prompt("s", "hi", received.append))

    assert [(e.type, e.text) for e in received] == [
        ("runtime_turn_started", None),
        ("thought", "plan "), ("thought", "first"),
        ("assistant_message_chunk", "Hel"), ("assistant_message_chunk", "lo"),
        ("agent_message", "Hello"),
    ], "streamed thinking is not repeated by its finished block; the reply closes its chunks"
    assert turn.status == "completed" and turn.response == "Hello"


@pytest.mark.parametrize("interval, saved", [(60, ["Hello"]), (0, ["Hel", "lo"])])
def test_service_shows_one_message_for_a_streamed_reply(tmp_path, monkeypatch, interval, saved):
    from cleo.desktop.projection import stream_event_item

    # Streamed text waits for a save point: the interval, or whatever is logged next.
    monkeypatch.setattr("cleo.harnesses.service.STREAMED_TEXT_SAVE_SECONDS", interval)
    store = SessionStore(tmp_path / "memory")
    service = AgentService(tmp_path, session_store=store)
    provider = ClaudeProvider()
    monkeypatch.setattr(provider, "_connect", AsyncMock(
        return_value=_ClaudeRuntime(Client(streamed_turn()), SessionOptions(), str(tmp_path)),
    ))
    service.register(provider)

    async def scenario():
        session = await service.create_session("claude", str(tmp_path))
        live = []
        await service.prompt(session.id, "hi", on_event=live.append)
        state, shown = {}, {}
        for event in live:
            for update in stream_event_item(event, state):
                if update.get("type") == "upsert-item" and update["item"]["type"] == "message":
                    shown[update["item"]["id"]] = update["item"]["content"]
        assert list(shown.values()) == ["Hello"], "chunks and the finished reply are one item"
        events = store.read_events(session.id)
        replies = [(e["type"], e["content"]) for e in events
                   if e["type"] in {"assistant_fragment", "assistant_message"}]
        assert replies[:len(saved) + 1] == [
            *(("assistant_fragment", text) for text in saved), ("assistant_message", "Hello"),
        ], "streamed text is logged ahead of the reply that completes it"
        items = timeline_from_events(events)
        assert [i["content"] for i in items if i["type"] == "thought"] == ["plan first"]
        assert [i["content"] for i in items if i["type"] == "message"
                and i.get("role") == "assistant"] == ["Hello"]

    asyncio.run(scenario())


@pytest.mark.parametrize("attached", [True, False])
def test_interrupted_text_is_live_only_without_a_native_record(tmp_path, monkeypatch, attached):
    store = SessionStore(tmp_path / "memory")
    service = AgentService(tmp_path, session_store=store)
    provider = ClaudeProvider()
    client = Client([_delta("text_delta", "only "), _delta("text_delta", "half")])
    monkeypatch.setattr(provider, "_connect", AsyncMock(
        return_value=_ClaudeRuntime(client, SessionOptions(), str(tmp_path)),
    ))
    service.register(provider)

    async def scenario():
        session = await service.create_session("claude", str(tmp_path))
        with pytest.raises(RuntimeError, match="ResultMessage"):
            await service.prompt(session.id, "hi", on_event=[].append if attached else None)
        items = timeline_from_events(store.read_events(session.id))
        answers = [item["content"] for item in items if item.get("role") == "assistant"]
        assert answers == ["only half"]
        reopened = SessionStore(tmp_path / "memory")
        assert "only half" not in str(reopened.read_events(session.id))

    asyncio.run(scenario())


def resumed_after_a_dropped_task():
    """Issue #253: what the CLI sends first on a stream that resumes a session whose
    background task ended with the previous stream, before it reads the new prompt."""
    return [
        _system("task_notification", task_id="bg-1", run_id="run-1", tool_use_id="tool-1",
                status="killed", output_file="bg-1.output", summary="Background command killed"),
        _system("init", session_id="native"),
        replace(_result("", origin={"kind": "task-notification"}), num_turns=0,
                total_cost_usd=0.0045, uuid="stale"),
    ]


def test_result_for_a_task_that_ended_with_the_previous_stream_is_not_the_reply():
    client = Client([
        *resumed_after_a_dropped_task(),
        _system("init", session_id="native"),
        AssistantMessage(content=[TextBlock(text="NEXT")], model="test"),
        replace(_result("NEXT"), usage={"input_tokens": 3, "output_tokens": 1},
                total_cost_usd=0.0049, uuid="own"),
    ])
    provider, runtime = _provider(client)
    received = []

    turn = asyncio.run(asyncio.wait_for(provider.prompt("s", "next", received.append), 2))

    assert turn.status == "completed" and turn.response == "NEXT"
    assert turn.turn_id == "own"
    assert [e.text for e in received if e.type == "agent_message"] == ["NEXT"]
    assert [e.data["call_id"] for e in received if e.type == "usage"] == ["own"], (
        "the earlier result repeats the session's cost; it is not a model call of this turn")
    assert client.disconnected == 0 and not runtime.needs_reconnect
    assert runtime.absorbable_wakeups == 0 and runtime.owed_wakeups == 0


def test_send_after_the_wait_limit_gets_its_own_reply_and_leaves_nothing_behind(monkeypatch):
    monkeypatch.setenv(BACKGROUND_WAIT_ENV, "0.2")
    first = Client(stage_one(), hold_after_first=True)
    resumed = Client(
        [*resumed_after_a_dropped_task(), _system("init", session_id="native"),
         AssistantMessage(content=[TextBlock(text="NEXT")], model="test"), _result("NEXT")],
        [_system("init", session_id="native"),
         AssistantMessage(content=[TextBlock(text="THIRD")], model="test"), _result("THIRD")],
    )

    class Resumed(Client):
        """One stream read by two prompts in turn, as the SDK's is."""

        def __init__(self):
            super().__init__()
            self.frames = iter([frame for section in resumed.sections for frame in section])

        async def receive_messages(self):
            for frame in self.frames:
                yield frame
                if isinstance(frame, ResultMessage) and frame.num_turns:
                    return

    provider, runtime = _provider(first)
    second = Resumed()
    connections = []

    async def connect(cwd, model, **options):
        connections.append(options)
        return _ClaudeRuntime(second, SessionOptions(), cwd)

    monkeypatch.setattr(provider, "_connect", connect)

    async def scenario():
        timed_out = await asyncio.wait_for(provider.prompt("s", "run it"), 3)
        assert timed_out.status == "failed" and runtime.needs_reconnect
        answered = await asyncio.wait_for(provider.prompt("s", "next"), 3)
        third = await asyncio.wait_for(provider.prompt("s", "third"), 3)
        return answered, third

    answered, third = asyncio.run(scenario())

    assert connections and connections[0]["resume"] == "native", "history is resumed, not lost"
    assert second.queries == ["next", "third"]
    assert (answered.status, answered.response) == ("completed", "NEXT"), (
        "the reply to this message, not the end of the dropped task")
    assert (third.status, third.response) == ("completed", "THIRD"), (
        "no reply was left on the stream for the following message to read")
    assert second.disconnected == 0


def test_notice_before_the_prompt_without_a_result_of_its_own_only_delays_the_end(monkeypatch):
    """The stale notice alone (no result for it) must not hold the reply back for long."""
    monkeypatch.setattr("cleo.integrations.harnesses.claude.ABSORBED_SETTLE_SECONDS", 0.2)
    client = Client([
        resumed_after_a_dropped_task()[0],
        _system("init", session_id="native"),
        AssistantMessage(content=[TextBlock(text="NEXT")], model="test"),
        _result("NEXT"),
    ], hold_after_first=True)
    provider, runtime = _provider(client)

    turn = asyncio.run(asyncio.wait_for(provider.prompt("s", "next"), 2))

    assert turn.status == "completed" and turn.response == "NEXT"
    assert client.disconnected == 0 and not runtime.needs_reconnect


FOREGROUND = {"task_id": "fg-1", "run_id": "run-f", "task_type": "local_bash",
              "description": "Sleep 6 seconds then echo SLEPT"}


def foreground_command(*, started, then=()):
    """A tool call the turn waits for; the CLI reports longer ones as tasks all the same
    (Claude Code 2.1.310: ``task_started`` after about three seconds, a notice at the end)."""
    return [
        AssistantMessage(content=[ToolUseBlock(id="tool-1", name="Bash", input={
            "command": "sleep 6 && echo SLEPT"})], model="test"),
        _system("task_started", **FOREGROUND, tool_use_id="tool-1", **started),
        *then,
        _system("task_notification", task_id="fg-1", run_id="run-f", tool_use_id="tool-1",
                status="completed", output_file="", summary=FOREGROUND["description"]),
        UserMessage(content=[ToolResultBlock(tool_use_id="tool-1", content="SLEPT")]),
        AssistantMessage(content=[TextBlock(text="DONE")], model="test"),
        _result("DONE"),
    ]


def test_turn_ends_with_its_reply_after_a_command_it_waited_for(monkeypatch):
    """Its notice opens no follow-up turn; waiting for one kept the task "running" for the
    settle window after every reply that followed a longer command."""
    monkeypatch.setattr("cleo.integrations.harnesses.claude.ABSORBED_SETTLE_SECONDS", 30)
    client = Client(foreground_command(started={"is_backgrounded": False}), hold_after_first=True)
    provider, runtime = _provider(client)
    received = []

    turn = asyncio.run(asyncio.wait_for(provider.prompt("s", "run it", received.append), 1))

    assert turn.status == "completed" and turn.response == "DONE"
    assert runtime.absorbable_wakeups == 0 and not runtime.unowed
    assert client.disconnected == 0 and not runtime.needs_reconnect
    assert [e.type for e in received if e.type.startswith("tool")] == [
        "tool_call", "tool_result",
    ], "a command the turn waits for is its tool call, not a background item"


@pytest.mark.parametrize("started,then", [
    # Not said to run in the foreground: nothing is assumed about its notice.
    ({}, ()),
    # Started in the foreground and moved to the background while it ran.
    ({"is_backgrounded": False}, (_system("background_tasks_changed", tasks=[FOREGROUND]),)),
    ({"is_backgrounded": False}, (_system("task_updated", task_id="fg-1", run_id="run-f",
                                          patch={"is_backgrounded": True}),)),
])
def test_notice_of_a_task_not_known_to_be_waited_for_still_gets_its_settle_window(
        monkeypatch, started, then):
    monkeypatch.setattr("cleo.integrations.harnesses.claude.ABSORBED_SETTLE_SECONDS", 0.3)
    client = Client(foreground_command(started=started, then=then), hold_after_first=True)
    provider, runtime = _provider(client)
    loop_time = []

    async def scenario():
        loop = asyncio.get_running_loop()
        began = loop.time()
        turn = await asyncio.wait_for(provider.prompt("s", "run it"), 3)
        loop_time.append(loop.time() - began)
        return turn

    turn = asyncio.run(scenario())

    assert turn.status == "completed" and turn.response == "DONE"
    assert loop_time[0] >= 0.25, "a follow-up turn was given the chance to open"
    assert client.disconnected == 0
