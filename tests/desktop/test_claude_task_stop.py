"""Stopping a Claude task from the desktop, and sending again right away (#229).

The real ``DesktopService``, ``AgentAdapter`` and ``ClaudeProvider`` on a fed SDK stream: the
stop interrupts the turn instead of dropping the process, the task shows the run as cancelled,
and the next message is answered on the same connection with nothing of the stopped turn in it.
"""

import asyncio

import pytest

from tests.desktop.test_claude_task_steering import Task
from tests.integrations.test_claude_steering import (
    _background_stage,
    _ran,
    _result,
    _runs,
    _says,
    _system,
)
from tests.integrations.test_claude_stop import _interrupted


@pytest.fixture(autouse=True)
def _no_git(monkeypatch):
    monkeypatch.setattr("cleo.desktop.service.create_git_checkpoint", lambda *_a: None)
    monkeypatch.setattr("cleo.desktop.service.read_git_diff", lambda _cwd: None)
    monkeypatch.setattr("cleo.integrations.harness_migration.check_resume_migration",
                        lambda *_a: None)


def test_stop_keeps_the_connection_and_the_next_message_gets_its_own_reply(tmp_path, monkeypatch):
    async def scenario():
        task = Task(tmp_path, monkeypatch)
        connections = []
        connect = task.provider._connect

        async def counted(*args, **kwargs):
            connections.append(kwargs.get("resume"))
            return await connect(*args, **kwargs)

        monkeypatch.setattr(task.provider, "_connect", counted)
        await task.start(_says("working on it"), _runs())
        task.client.after_interrupt = [_ran(output="The user doesn't want to proceed"),
                                       _interrupted()]

        stopped = await task.service.cancel_run(thread_id="task", run_id="run-1")
        assert stopped == {"cancelled": True} and task.run.done()
        assert task.client.interrupted == 1 and task.client.disconnected == 0
        assert task.service.store.load_manifest("task")["status"] == "cancelled"
        assert [e["type"] for e in task.events if e["type"] in {"done", "error"}] == ["error"]
        # Stopping again, once the run has ended, is answered and changes nothing.
        assert await task.service.cancel_run(thread_id="task", run_id="run-1") == {
            "cancelled": False}
        assert task.client.interrupted == 1

        events = []

        async def emit(event):
            events.append(event)

        following = asyncio.create_task(task.service.stream_turn(
            thread_id="task", run_id="run-2", prompt="next", attachments=[], emit=emit))
        task.client.feed(_system("init", session_id="native"), _says("NEXT"), _result("NEXT"))
        await asyncio.wait_for(following, 3)

        assert [e["type"] for e in events if e["type"] in {"done", "error"}] == ["done"]
        assert task.client.prompts == ["work", "next"]
        assert connections == ["native"], "the session was not resumed a second time"
        rows = await task.conversation()
        assert rows[0] == ("user", "work") and ("assistant", "working on it") in rows, (
            "what the stopped turn had shown stays in the conversation")
        assert rows[-2:] == [("user", "next"), ("assistant", "NEXT")]

    asyncio.run(scenario())


def test_stop_while_background_tasks_run_stops_them_and_keeps_the_connection(
        tmp_path, monkeypatch):
    async def scenario():
        task = Task(tmp_path, monkeypatch)
        await task.start(*_background_stage())
        await task.until(lambda: task.provider._sessions and next(
            iter(task.provider._sessions.values())).waiting)

        assert await task.service.cancel_run(thread_id="task", run_id="run-1") == {
            "cancelled": True}
        assert task.client.stopped == ["bg-1"], "the task does not outlive the run it belongs to"
        assert task.client.interrupted == 0 and task.client.disconnected == 0

        events = []

        async def emit(event):
            events.append(event)

        following = asyncio.create_task(task.service.stream_turn(
            thread_id="task", run_id="run-2", prompt="next", attachments=[], emit=emit))
        task.client.feed(_system("init", session_id="native"), _says("NEXT"), _result("NEXT"))
        await asyncio.wait_for(following, 2)

        assert [e["type"] for e in events if e["type"] in {"done", "error"}] == ["done"]
        assert (await task.conversation())[-2:] == [("user", "next"), ("assistant", "NEXT")]
        assert task.client.disconnected == 0

    asyncio.run(scenario())
