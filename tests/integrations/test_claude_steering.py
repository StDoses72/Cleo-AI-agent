"""A message added to a running Claude turn is written to its stream and read by Claude.

The frame orders below are what Claude Code 2.1.310 / claude-agent-sdk 0.2.174 emitted in real
runs with ``--replay-user-messages``: the CLI repeats a user message (same ``uuid``) when it
reads it into the conversation. A message written while a tool runs is read at that tool's
result, inside the running turn. One written while the final reply is being generated is read
after that turn's result, as the start of a turn the CLI opens for it at once; several such
messages are read together and answered by one result.
"""

import asyncio

import pytest
from claude_agent_sdk import (
    AssistantMessage,
    ResultMessage,
    SystemMessage,
    TextBlock,
    ToolResultBlock,
    ToolUseBlock,
    UserMessage,
)

from cleo.harnesses.capabilities import Capability, capabilities_of
from cleo.harnesses.control import SessionOptions, SteerRejected
from cleo.integrations.harnesses.claude import ClaudeProvider, _ClaudeRuntime

TASK = {"task_id": "bg-1", "run_id": "run-1", "task_type": "local_bash",
        "description": "Sleep then echo"}
NOTICE = {"kind": "task-notification", "producer": "session-task", "runId": "run-1"}


def _result(text, **extra):
    return ResultMessage(subtype="success", duration_ms=1, duration_api_ms=1, is_error=False,
                         num_turns=1, session_id="native", result=text, **extra)


def _system(subtype, **data):
    return SystemMessage(subtype=subtype, data={"type": "system", "subtype": subtype, **data})


def _says(text):
    return AssistantMessage(content=[TextBlock(text=text)], model="test")


def _runs(tool_id="tool-1", **tool_input):
    return AssistantMessage(content=[ToolUseBlock(
        id=tool_id, name="Bash", input={"command": "sleep 6", **tool_input})], model="test")


def _ran(tool_id="tool-1", output="SLEPT"):
    return UserMessage(content=[ToolResultBlock(tool_use_id=tool_id, content=output)])


class Stream:
    """SDK client fake whose frames are fed while the turn runs."""

    def __init__(self):
        self.prompts = []
        self.written = []
        self.frames = asyncio.Queue()
        self.interrupted = 0
        self.disconnected = 0
        # Frames the CLI sends once interrupted: the stopped turn's last ones.
        self.after_interrupt = []
        # Tasks asked to stop, and what the CLI sends for each (default: see ``stop_task``).
        self.stopped = []
        self.after_stop_task = {}

    async def query(self, prompt):
        if isinstance(prompt, str):
            self.prompts.append(prompt)
            return
        async for message in prompt:
            self.written.append(message)

    def feed(self, *frames):
        for frame in frames:
            self.frames.put_nowait(frame)

    def replay(self, *indexes):
        """Frames of the CLI reading the written messages at these positions."""
        return [UserMessage(content=self.written[index]["message"]["content"],
                            uuid=self.written[index]["uuid"]) for index in indexes]

    async def interrupt(self):
        self.interrupted += 1
        self.feed(*self.after_interrupt)

    async def stop_task(self, task_id):
        """The CLI reports the task killed, then stopped, then the tasks still running
        (Claude Code 2.1.310); all three precede the acknowledgement."""
        self.stopped.append(task_id)
        self.feed(*self.after_stop_task.get(task_id, [
            _system("task_updated", task_id=task_id, patch={"status": "killed"}),
            _system("task_notification", task_id=task_id, status="stopped", summary="stopped"),
            _system("background_tasks_changed", tasks=[]),
        ]))

    async def disconnect(self):
        self.disconnected += 1
        self.frames.put_nowait(None)

    async def receive_messages(self):
        while (frame := await self.frames.get()) is not None:
            yield frame


class Run:
    """One prompt in progress on a fed stream, with the events it has published."""

    def __init__(self):
        self.client = Stream()
        self.provider = ClaudeProvider()
        self.runtime = _ClaudeRuntime(self.client, SessionOptions(), ".")
        self.provider._sessions["s"] = self.runtime
        self.events = []
        self.task = None

    async def start(self, *frames):
        """Send the prompt, feed its first frames and return the turn id it announced."""
        self.task = asyncio.create_task(self.provider.prompt("s", "work", self.events.append))
        self.client.feed(_system("init", session_id="native"), *frames)
        await self.settle()
        assert self.events[0].type == "runtime_turn_started"
        return self.events[0].data["native_turn_id"]

    async def settle(self):
        """Let the turn read everything fed so far."""
        for _ in range(50):
            if self.client.frames.empty():
                break
            await asyncio.sleep(0)
        for _ in range(5):
            await asyncio.sleep(0)

    async def steer(self, text, turn):
        """Write a message into the turn; the future returned resolves when Claude reads it."""
        read = await self.provider.steer("s", text, turn)
        await self.settle()
        return read

    async def feed(self, *frames):
        self.client.feed(*frames)
        await self.settle()

    def replies(self):
        return [event.text for event in self.events if event.type == "agent_message"]


def test_claude_declares_native_steering():
    assert Capability.NATIVE_STEER in capabilities_of(ClaudeProvider)


def test_message_added_while_a_tool_runs_is_read_inside_that_turn():
    async def scenario():
        run = Run()
        turn = await run.start(_runs())
        adding = await run.steer("also say BANANA", turn)

        assert run.client.prompts == ["work"], "the message is not a new prompt"
        assert len(run.client.written) == 1
        written = run.client.written[0]
        assert written["type"] == "user" and written["message"] == {
            "role": "user", "content": "also say BANANA"}
        assert written["uuid"], "the CLI repeats the message under this id when it reads it"
        assert not adding.done(), "written is not read: Claude is still running the tool"

        await run.feed(_ran(), *run.client.replay(0))
        await asyncio.wait_for(adding, 1)
        assert not run.runtime.steers

        await run.feed(_says("DONE BANANA"), _result("DONE BANANA"))
        result = await asyncio.wait_for(run.task, 1)
        assert result.status == "completed" and result.response == "DONE BANANA"
        assert run.client.disconnected == 0 and not run.runtime.needs_reconnect
        assert run.runtime.steer_turn is None and not run.runtime.active

    asyncio.run(scenario())


@pytest.mark.parametrize("moment", ["another turn", "before the stream answers", "after the turn"])
def test_message_for_a_turn_that_is_not_running_is_rejected_unwritten(moment):
    async def scenario():
        run = Run()
        if moment == "before the stream answers":
            run.task = asyncio.create_task(run.provider.prompt("s", "work", run.events.append))
            await run.settle()
            turn = "claude_steer_unannounced"
        else:
            turn = await run.start(_runs())
        if moment == "another turn":
            turn = "claude_steer_of_an_earlier_prompt"
        if moment == "after the turn":
            await run.feed(_ran(), _says("DONE"), _result("DONE"))
            await asyncio.wait_for(run.task, 1)

        with pytest.raises(SteerRejected):
            await run.provider.steer("s", "too late", turn)
        assert run.client.written == [], "a rejected message never reaches Claude"
        assert not run.runtime.steers

        if moment != "after the turn":
            run.client.feed(_system("init", session_id="native"), _says("DONE"), _result("DONE"))
            await asyncio.wait_for(run.task, 1)

    asyncio.run(scenario())


def test_turn_that_ends_before_reading_a_message_goes_on_into_the_turn_opened_for_it():
    async def scenario():
        run = Run()
        turn = await run.start(_says("1 2 3"))
        adding = await run.steer("then say BANANA", turn)

        # The reply was already being written: the turn ends without having read the message.
        await run.feed(_result("1 2 3"))
        assert not run.task.done(), "Claude runs the message next; that reply belongs here too"
        assert not adding.done()

        await run.feed(_system("init", session_id="native"), *run.client.replay(0))
        await asyncio.wait_for(adding, 1)
        await run.feed(_says("BANANA"), _result("BANANA"))
        result = await asyncio.wait_for(run.task, 1)

        assert result.status == "completed" and result.response == "BANANA"
        assert run.replies() == ["1 2 3", "BANANA"]
        assert run.client.prompts == ["work"] and len(run.client.written) == 1
        assert run.client.disconnected == 0 and not run.runtime.needs_reconnect
        assert not [e for e in run.events if e.type == "status"], "no background stage ended"

    asyncio.run(scenario())


def test_messages_read_together_are_each_received_and_answered_once():
    async def scenario():
        run = Run()
        turn = await run.start(_says("1 2 3"))
        first = await run.steer("say BANANA", turn)
        second = await run.steer("and CHERRY", turn)
        assert [m["message"]["content"] for m in run.client.written] == [
            "say BANANA", "and CHERRY"], "written in the order they were added"

        # The CLI repeats the first before the turn opens and the second with the reply.
        await run.feed(_result("1 2 3"), *run.client.replay(0))
        await asyncio.wait_for(first, 1)
        assert not second.done() and not run.task.done()
        await run.feed(_system("init", session_id="native"), *run.client.replay(1))
        await asyncio.wait_for(second, 1)
        await run.feed(_says("BANANA CHERRY"), _result("BANANA CHERRY"))
        result = await asyncio.wait_for(run.task, 1)

        assert result.response == "BANANA CHERRY"
        assert run.replies() == ["1 2 3", "BANANA CHERRY"]
        assert run.client.disconnected == 0

    asyncio.run(scenario())


def test_message_unread_when_the_turn_is_stopped_ends_with_the_stream():
    async def scenario():
        run = Run()
        turn = await run.start(_runs())
        adding = await run.steer("also say BANANA", turn)

        await run.provider.cancel("s")
        assert run.client.interrupted == 1
        # The interrupted turn ends; left alone, the CLI would now run the message by itself.
        await run.feed(ResultMessage(
            subtype="error_during_execution", duration_ms=1, duration_api_ms=1, is_error=True,
            num_turns=3, session_id="native", stop_reason="tool_use"))
        result = await asyncio.wait_for(run.task, 1)

        assert result.status == "cancelled" and result.response is None
        assert result.error is None, "stopped on request, not broken"
        assert run.client.disconnected == 1 and run.runtime.needs_reconnect, (
            "the next prompt must not read the reply to a message nobody waited for")
        with pytest.raises(RuntimeError) as unread:
            await asyncio.wait_for(adding, 1)
        assert not isinstance(unread.value, SteerRejected), (
            "written but unread is not a safe rejection: it must not be offered for resending")
        with pytest.raises(SteerRejected):
            await run.provider.steer("s", "after the stop", turn)

    asyncio.run(scenario())


def test_stop_that_ends_without_an_error_still_does_not_run_the_unread_message():
    async def scenario():
        run = Run()
        turn = await run.start(_says("1 2"))
        adding = await run.steer("then say BANANA", turn)
        await run.provider.cancel("s")
        await run.feed(_result("1 2"))
        result = await asyncio.wait_for(run.task, 1)

        assert result.status == "completed" and result.response == "1 2"
        assert run.client.disconnected == 1 and run.runtime.needs_reconnect
        with pytest.raises(RuntimeError):
            await asyncio.wait_for(adding, 1)

    asyncio.run(scenario())


def test_cancelling_the_run_drops_the_stream_and_the_unread_message():
    async def scenario():
        run = Run()
        turn = await run.start(_runs())
        adding = await run.steer("also say BANANA", turn)

        run.task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await run.task
        assert run.client.disconnected == 1 and run.runtime.needs_reconnect
        assert run.runtime.steer_turn is None and not run.runtime.steers
        with pytest.raises(RuntimeError):
            await asyncio.wait_for(adding, 1)

    asyncio.run(scenario())


def test_turn_for_an_unread_message_that_never_opens_ends_the_run_and_drops_the_stream(
        monkeypatch):
    monkeypatch.setattr("cleo.integrations.harnesses.claude.STEER_OPEN_SECONDS", 0.2)

    async def scenario():
        run = Run()
        turn = await run.start(_says("1 2 3"))
        adding = await run.steer("then say BANANA", turn)
        await run.feed(_result("1 2 3"))
        result = await asyncio.wait_for(run.task, 2)

        assert result.status == "completed" and result.response == "1 2 3", (
            "the reply that did arrive is complete")
        assert run.client.disconnected == 1 and run.runtime.needs_reconnect
        with pytest.raises(RuntimeError):
            await asyncio.wait_for(adding, 1)

    asyncio.run(scenario())


def test_write_that_fails_leaves_no_message_to_wait_for():
    async def scenario():
        run = Run()
        turn = await run.start(_runs())

        async def broken(_prompt):
            raise ConnectionError("pipe closed")

        run.client.query = broken
        with pytest.raises(ConnectionError):
            await run.provider.steer("s", "also say BANANA", turn)
        assert not run.runtime.steers

        await run.feed(_ran(), _says("DONE"), _result("DONE"))
        result = await asyncio.wait_for(run.task, 1)
        assert result.response == "DONE" and run.client.disconnected == 0

    asyncio.run(scenario())


def _background_stage():
    return [
        _runs(run_in_background=True),
        _system("background_tasks_changed", tasks=[TASK]),
        _system("task_started", **TASK, tool_use_id="tool-1", is_backgrounded=True),
        _ran(output="Command running in background with ID: bg-1"),
        _says("STAGE1: started"),
        _result("STAGE1: started"),
    ]


def _wake_up():
    return [
        _system("task_updated", task_id="bg-1", run_id="run-1", patch={"status": "completed"}),
        _system("task_notification", task_id="bg-1", run_id="run-1", tool_use_id="tool-1",
                status="completed", output_file="bg-1.output", summary="done"),
        _system("background_tasks_changed", tasks=[]),
        _system("init", session_id="native"),
        _says("STAGE2: BG_DONE"),
        _result("STAGE2: BG_DONE", origin=NOTICE),
    ]


def test_message_added_while_background_tasks_run_is_answered_and_the_wait_goes_on():
    async def scenario():
        run = Run()
        turn = await run.start(*_background_stage())
        assert run.runtime.waiting and run.runtime.background

        adding = await run.steer("say MIDWAIT", turn)
        await run.feed(_system("init", session_id="native"), *run.client.replay(0))
        await asyncio.wait_for(adding, 1)
        await run.feed(_says("MIDWAIT"), _result("MIDWAIT"))

        assert not run.task.done(), "the background task still owes its reply"
        assert run.runtime.waiting and run.runtime.owed_wakeups == 0

        await run.feed(*_wake_up())
        result = await asyncio.wait_for(run.task, 1)
        assert result.status == "completed" and result.response == "STAGE2: BG_DONE"
        assert run.replies() == ["STAGE1: started", "MIDWAIT", "STAGE2: BG_DONE"]
        assert run.client.disconnected == 0

    asyncio.run(scenario())


def test_reply_to_an_added_message_is_not_taken_for_the_wake_up_a_finished_task_owes():
    """Without the result's origin, only who opened the turn tells the two apart."""
    async def scenario():
        run = Run()
        turn = await run.start(*_background_stage())
        # The task ends while Claude is idle: it now owes a turn of its own.
        await run.feed(*_wake_up()[:3])
        assert run.runtime.owed_wakeups == 1

        adding = await run.steer("say MIDWAIT", turn)
        await run.feed(_system("init", session_id="native"), *run.client.replay(0))
        await asyncio.wait_for(adding, 1)
        await run.feed(_says("MIDWAIT"), _result("MIDWAIT"))
        assert not run.task.done() and run.runtime.owed_wakeups == 1

        await run.feed(_system("init", session_id="native"), _says("STAGE2: BG_DONE"),
                       _result("STAGE2: BG_DONE"))
        result = await asyncio.wait_for(run.task, 1)
        assert result.response == "STAGE2: BG_DONE"

    asyncio.run(scenario())


def test_message_read_inside_a_wake_up_turn_leaves_that_turn_a_wake_up():
    async def scenario():
        run = Run()
        turn = await run.start(*_background_stage())
        await run.feed(*_wake_up()[:4], _runs("tool-2"))
        adding = await run.steer("also say BANANA", turn)
        await run.feed(_ran("tool-2"), *run.client.replay(0))
        await asyncio.wait_for(adding, 1)
        await run.feed(_says("STAGE2: BANANA"), _result("STAGE2: BANANA"))

        result = await asyncio.wait_for(run.task, 1)
        assert result.status == "completed" and result.response == "STAGE2: BANANA"

    asyncio.run(scenario())
