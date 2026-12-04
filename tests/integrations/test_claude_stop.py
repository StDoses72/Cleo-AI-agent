"""Stopping a Claude run interrupts the turn and keeps the process (#229).

The desktop stops a run by cancelling it. The provider used to drop the CLI process there,
which took about five seconds, and the next message had to resume the session on a new one.
An interrupted turn ends with its own result in milliseconds (Claude Code 2.1.310: a rejected
tool result, then ``error_during_execution``); once that is read the stream holds nothing of
the stopped run and the next prompt uses it as it is. A stream that cannot be left clean is
still dropped: background tasks or unread messages would open turns on it later.
"""

import asyncio

import pytest
from claude_agent_sdk import ResultMessage

from tests.integrations.test_claude_steering import (
    NOTICE,
    TASK,
    Run,
    _ran,
    _result,
    _runs,
    _says,
    _system,
)


def _interrupted(**extra):
    return ResultMessage(subtype="error_during_execution", duration_ms=1, duration_api_ms=1,
                         is_error=True, num_turns=2, session_id="native",
                         stop_reason="tool_use", **extra)


async def _stop(run):
    run.task.cancel()
    with pytest.raises(asyncio.CancelledError):
        await asyncio.wait_for(run.task, 2)


async def _next_reply(run, text="NEXT"):
    """The prompt after the stop, answered on whatever stream the runtime now has."""
    events = []
    following = asyncio.create_task(run.provider.prompt("s", "next", events.append))
    run.client.feed(_system("init", session_id="native"), _says(text), _result(text))
    return await asyncio.wait_for(following, 2)


@pytest.mark.parametrize("doing", ["running a tool", "writing the reply"])
def test_stopped_turn_is_interrupted_and_the_next_message_uses_the_same_process(doing):
    async def scenario():
        run = Run()
        await run.start(_runs() if doing == "running a tool" else _says("1 2 3"))
        run.client.after_interrupt = [_ran(output="The user doesn't want to proceed"),
                                      _interrupted()]
        await _stop(run)

        assert run.client.interrupted == 1
        assert run.client.disconnected == 0 and not run.runtime.needs_reconnect
        assert not run.runtime.active and run.runtime.steer_turn is None

        answered = await _next_reply(run)
        assert (answered.status, answered.response) == ("completed", "NEXT"), (
            "the stopped turn's result was read with it, not left for this prompt")
        assert run.client.prompts == ["work", "next"] and run.client.disconnected == 0

    asyncio.run(scenario())


def test_stop_releases_a_tool_waiting_for_approval_before_the_interrupt():
    async def scenario():
        run = Run()
        await run.start(_runs())
        order = []
        cancel_approvals = run.runtime.approvals.cancel_all

        async def released():
            order.append("approvals released")
            await cancel_approvals()

        async def interrupt():
            order.append("interrupt")
            run.client.interrupted += 1
            run.client.feed(_interrupted())

        run.runtime.approvals.cancel_all = released
        run.client.interrupt = interrupt
        await _stop(run)

        assert order[:2] == ["approvals released", "interrupt"]
        assert run.client.disconnected == 0

    asyncio.run(scenario())


@pytest.mark.parametrize("failure", ["no result", "interrupt refused", "stream ended"])
def test_turn_that_does_not_end_on_the_interrupt_is_dropped_with_its_stream(monkeypatch, failure):
    monkeypatch.setattr("cleo.integrations.harnesses.claude.INTERRUPT_SECONDS", 0.2)

    async def scenario():
        run = Run()
        await run.start(_runs())
        if failure == "interrupt refused":
            async def refuse():
                raise RuntimeError("Control request timeout: interrupt")
            run.client.interrupt = refuse
        elif failure == "stream ended":
            run.client.after_interrupt = [None]
        await _stop(run)

        assert run.client.disconnected == 1 and run.runtime.needs_reconnect, (
            "what is left on this stream is unknown; the next prompt resumes on a new one")
        assert not run.runtime.active

    asyncio.run(scenario())


def test_stop_with_background_tasks_running_drops_the_stream_without_an_interrupt():
    async def scenario():
        run = Run()
        await run.start(
            _runs(run_in_background=True),
            _system("background_tasks_changed", tasks=[TASK]),
            _system("task_started", **TASK, tool_use_id="tool-1", is_backgrounded=True),
            _ran(output="Command running in background with ID: bg-1"),
            _says("still working"),
        )
        assert run.runtime.background and not run.runtime.waiting
        await _stop(run)

        assert run.client.interrupted == 0, "an interrupt would leave the task to wake Claude later"
        assert run.client.disconnected == 1 and run.runtime.needs_reconnect

    asyncio.run(scenario())


def test_stop_before_the_cli_shows_it_started_the_prompt_drops_the_stream():
    """An interrupt reaches only a turn that is running; a prompt still queued would run after."""
    async def scenario():
        run = Run()
        run.task = asyncio.create_task(run.provider.prompt("s", "work", run.events.append))
        await run.settle()
        await _stop(run)

        assert run.client.interrupted == 0
        assert run.client.disconnected == 1 and run.runtime.needs_reconnect

    asyncio.run(scenario())


def test_result_of_a_turn_from_before_the_prompt_is_not_taken_for_the_stopped_one():
    async def scenario():
        run = Run()
        await run.start()
        # Interrupted while the CLI still reports a task that ended with an earlier stream
        # (#253): that result is not the stopped turn's, which follows.
        run.client.after_interrupt = [
            ResultMessage(subtype="success", duration_ms=1, duration_api_ms=1, is_error=False,
                          num_turns=0, session_id="native", result="", origin=NOTICE),
            _interrupted(),
        ]
        await _stop(run)
        assert run.client.disconnected == 0

        answered = await _next_reply(run)
        assert answered.response == "NEXT"

    asyncio.run(scenario())


def test_run_stopped_after_its_reply_arrived_leaves_the_stream_as_it_is():
    """Nothing is running then: an interrupt would get no result to wait for."""
    async def scenario():
        run = Run()
        held = asyncio.Event()

        async def slow(event):
            run.events.append(event)
            if event.type == "usage":
                held.set()
                await asyncio.Event().wait()

        run.task = asyncio.create_task(run.provider.prompt("s", "work", slow))
        run.client.feed(_system("init", session_id="native"), _says("DONE"),
                        ResultMessage(subtype="success", duration_ms=1, duration_api_ms=1,
                                      is_error=False, num_turns=1, session_id="native",
                                      result="DONE", usage={"input_tokens": 1, "output_tokens": 1}))
        await asyncio.wait_for(held.wait(), 1)
        await _stop(run)

        assert run.client.interrupted == 0 and run.client.disconnected == 0
        assert not run.runtime.needs_reconnect
        assert (await _next_reply(run)).response == "NEXT"

    asyncio.run(scenario())


def test_stop_requested_through_the_provider_reports_a_stopped_turn_not_a_failed_one():
    async def scenario():
        run = Run()
        await run.start(_runs())
        run.client.after_interrupt = [_interrupted()]
        await run.provider.cancel("s")
        result = await asyncio.wait_for(run.task, 1)

        assert result.status == "cancelled" and result.error is None and result.response is None
        assert run.client.disconnected == 0 and not run.runtime.needs_reconnect

    asyncio.run(scenario())
