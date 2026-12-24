"""A message added to a running Claude task, through the desktop service (#228).

The real ``DesktopService``, ``AgentAdapter`` and ``ClaudeProvider`` run against a fed SDK
stream: the receipt goes queued, delivering and received as the CLI reads the message, and the
message stays where it was added when the conversation is loaded again.
"""

import asyncio

import pytest

from cleo.desktop.projection import timeline_from_events
from cleo.harnesses import AgentAdapter
from cleo.harnesses.control import SessionOptions
from cleo.integrations.harnesses.claude import ClaudeProvider, _ClaudeRuntime
from tests.desktop.test_service import _service
from tests.integrations.test_claude_steering import (
    Stream,
    _ran,
    _result,
    _runs,
    _says,
    _system,
)


@pytest.fixture(autouse=True)
def _no_git(monkeypatch):
    monkeypatch.setattr("cleo.desktop.service.create_git_checkpoint", lambda *_a: None)
    monkeypatch.setattr("cleo.desktop.service.read_git_diff", lambda _cwd: None)
    monkeypatch.setattr("cleo.integrations.harness_migration.check_resume_migration",
                        lambda *_a: None)


class Task:
    """One Claude task whose turn is running on a fed stream."""

    def __init__(self, tmp_path, monkeypatch):
        self.service = _service(tmp_path)
        self.client = Stream()
        self.provider = ClaudeProvider()

        async def connect(cwd, _model, **_options):
            return _ClaudeRuntime(self.client, SessionOptions(), cwd)

        monkeypatch.setattr(self.provider, "_connect", connect)
        adapter = AgentAdapter(self.service.settings.active_directory_profile.root_path,
                               session_store=self.service.store)
        adapter.register(self.provider)
        self.service._adapter_instance = adapter
        self.service.store.create_session(
            session_id="task", space="productivity", project="workspace", provider="claude",
            owner_type="user", native_session_id="native", cwd=str(tmp_path / "workspace"),
        )
        self.events = []
        self.run = None

    async def emit(self, event):
        self.events.append(event)

    async def start(self, *frames):
        self.run = asyncio.create_task(self.service.stream_turn(
            thread_id="task", run_id="run-1", prompt="work", attachments=[], emit=self.emit,
        ))
        self.client.feed(_system("init", session_id="native"), *frames)
        await self.until(lambda: self.service._runs.steer_ready("task")
                         and self.service._runs.steering["task"].native_turn_id)

    async def until(self, condition, *, seconds=3):
        async with asyncio.timeout(seconds):
            while not condition():
                await asyncio.sleep(0.005)

    async def feed(self, *frames):
        self.client.feed(*frames)
        await self.until(self.client.frames.empty)
        await asyncio.sleep(0.02)

    async def steer(self, request_id, text):
        return await self.service.steer_run(
            thread_id="task", run_id="run-1", request_id=request_id, text=text)

    def status(self, request_id):
        return self.service._runs.steering["task"].records[request_id]["status"]

    def receipts(self, request_id):
        """Every receipt state the window was shown for one message, in order."""
        states = [event["item"]["steer"]["status"] for event in self.events
                  if event["type"] == "upsert-item" and event["item"].get("steer")
                  and event["item"]["steer"]["id"] == request_id]
        return [state for index, state in enumerate(states)
                if index == 0 or states[index - 1] != state]

    async def conversation(self):
        """The saved conversation in order: who said what, and which tools ran."""
        rows = []
        for item in (await self.service.load_thread(thread_id="task"))["items"]:
            if item["type"] == "message":
                rows.append(("steer" if item.get("steer") else item["role"], item["content"]))
            elif item["type"] == "tool":
                rows.append(("tool", item["name"]))
        return rows


def test_claude_task_takes_messages_into_the_running_turn(tmp_path, monkeypatch):
    async def scenario():
        task = Task(tmp_path, monkeypatch)
        profile = task.service._runtime_profile(task.service.store.load_manifest("task"))
        assert profile["steerMode"] == "native", "Claude no longer waits for the turn to end"

        await task.start(_runs())
        await task.until(lambda: any(e["type"] == "upsert-item" and e["item"]["type"] == "tool"
                                     for e in task.events))
        first = await task.steer("one", "also say BANANA")
        assert first["steer"]["mode"] == "native"
        await task.until(lambda: len(task.client.written) == 1)
        assert task.client.prompts == ["work"], "no second prompt is sent"
        assert task.client.written[0]["message"]["content"] == "also say BANANA"
        assert task.status("one") == "sending", "written, and Claude is still running the tool"

        await task.feed(_ran(), *task.client.replay(0))
        await task.until(lambda: task.status("one") == "received")
        await task.feed(_says("DONE BANANA"), _result("DONE BANANA"))
        await asyncio.wait_for(task.run, 3)

        assert task.receipts("one") == ["queued", "sending", "received"]
        assert [e["type"] for e in task.events if e["type"] in {"done", "error"}] == ["done"]
        expected = [("user", "work"), ("tool", "Bash"), ("steer", "also say BANANA"),
                    ("assistant", "DONE BANANA")]
        assert await task.conversation() == expected
        # Projected again from the saved events alone, the message is where it was added.
        saved = timeline_from_events(task.service.store.read_events("task"))
        assert [("steer" if item.get("steer") else item.get("role") or item["type"])
                for item in saved if item["type"] in {"message", "tool"}] == [
            "user", "tool", "steer", "assistant"]
        steer = next(item for item in saved if item.get("steer"))
        assert steer["steer"]["status"] == "received" and steer["content"] == "also say BANANA"
        assert task.client.disconnected == 0

    asyncio.run(scenario())


def test_messages_added_during_one_tool_are_read_together_and_answered_once(
        tmp_path, monkeypatch):
    async def scenario():
        task = Task(tmp_path, monkeypatch)
        await task.start(_runs())
        await task.steer("one", "also say BANANA")
        await task.steer("two", "and CHERRY before it")
        await task.until(lambda: len(task.client.written) == 2)
        assert [m["message"]["content"] for m in task.client.written] == [
            "also say BANANA", "and CHERRY before it",
        ], "the second is written while Claude has yet to read the first"
        assert (task.status("one"), task.status("two")) == ("sending", "sending")

        await task.feed(_ran(), *task.client.replay(0, 1))
        await task.until(lambda: (task.status("one"), task.status("two")) == (
            "received", "received"))
        await task.feed(_says("DONE CHERRY BANANA"), _result("DONE CHERRY BANANA"))
        await asyncio.wait_for(task.run, 3)

        assert await task.conversation() == [
            ("user", "work"), ("tool", "Bash"), ("steer", "also say BANANA"),
            ("steer", "and CHERRY before it"), ("assistant", "DONE CHERRY BANANA"),
        ]
        assert task.client.prompts == ["work"] and task.client.disconnected == 0

    asyncio.run(scenario())


def test_message_the_turn_ended_without_reading_is_answered_in_the_same_run(tmp_path, monkeypatch):
    async def scenario():
        task = Task(tmp_path, monkeypatch)
        await task.start(_says("1 2 3"))
        await task.steer("one", "then say BANANA")
        await task.until(lambda: len(task.client.written) == 1)
        await task.feed(_result("1 2 3"))
        assert not task.run.done() and task.status("one") == "sending"

        await task.feed(_system("init", session_id="native"), *task.client.replay(0))
        await task.until(lambda: task.status("one") == "received")
        await task.feed(_says("BANANA"), _result("BANANA"))
        await asyncio.wait_for(task.run, 3)

        assert task.client.prompts == ["work"], "the message was not sent again as a new turn"
        assert await task.conversation() == [
            ("user", "work"), ("assistant", "1 2 3"), ("steer", "then say BANANA"),
            ("assistant", "BANANA"),
        ]
        assert [e["type"] for e in task.events if e["type"] in {"done", "error"}] == ["done"]

    asyncio.run(scenario())


def test_stopping_the_run_leaves_an_unread_message_unconfirmed_and_never_resends_it(
        tmp_path, monkeypatch):
    async def scenario():
        task = Task(tmp_path, monkeypatch)
        await task.start(_runs())
        await task.steer("one", "also say BANANA")
        await task.until(lambda: len(task.client.written) == 1)

        await task.service.cancel_run(thread_id="task", run_id="run-1")
        assert task.run.done()

        receipt = await task.steer("one", "also say BANANA")
        assert receipt["steer"]["status"] == "uncertain" and not receipt["steer"]["retryable"]
        assert len(task.client.written) == 1, "asking again does not write it again"
        assert task.client.disconnected == 1, "the CLI cannot run the message on its own later"

    asyncio.run(scenario())


def test_message_sent_once_the_reply_is_complete_is_reported_undelivered(tmp_path, monkeypatch):
    async def scenario():
        task = Task(tmp_path, monkeypatch)
        await task.start(_says("DONE"), _result("DONE"))
        await asyncio.wait_for(task.run, 3)

        receipt = await task.steer("late", "one more thing")
        assert receipt["steer"]["status"] == "failed"
        assert task.client.written == [] and task.client.prompts == ["work"]

    asyncio.run(scenario())


def test_steered_image_travels_with_text_but_only_the_chip_is_saved(tmp_path, monkeypatch):
    import base64
    from pathlib import Path

    async def scenario():
        task = Task(tmp_path, monkeypatch)
        await task.start(_runs())
        picture = Path(__file__).resolve().parents[2] / "ui/public/cleo.png"
        encoded = base64.b64encode(picture.read_bytes()).decode()
        chip = {"name": picture.name, "path": str(picture), "size": picture.stat().st_size,
                "mimeType": "image/png", "thumbnail": "data:image/png;base64,AA"}
        params = dict(thread_id="task", run_id="run-1", request_id="picture", text="看这张图",
                      attachments=[{**chip, "base64": encoded}])
        receipt = await task.service.steer_run(**params)
        assert receipt["attachments"] == receipt["steer"]["attachments"] == [chip]
        await task.until(lambda: len(task.client.written) == 1)
        assert task.client.written[0]["message"]["content"] == [
            {"type": "text", "text": "看这张图"},
            {"type": "image", "source": {"type": "base64", "media_type": "image/png",
                                         "data": encoded}},
        ]
        await task.feed(_ran(), *task.client.replay(0))
        await task.until(lambda: task.status("picture") == "received")
        assert (await task.service.steer_run(**params))["steer"]["status"] == "received"
        with pytest.raises(ValueError, match="另一条指令"):
            await task.service.steer_run(**{**params, "attachments": []})
        assert len(task.client.written) == 1
        await task.feed(_says("OK"), _result("OK"))
        await asyncio.wait_for(task.run, 3)
        log = task.service.store.read_events("task")
        assert encoded not in str(log)
        saved = await task.service.load_thread(thread_id="task")
        steered = [item for item in saved["items"] if item.get("steer")]
        assert len(steered) == 1 and steered[0]["attachments"] == [chip]
        assert steered[0]["content"] == "看这张图"

    asyncio.run(scenario())


def test_large_image_steer_explicitly_reports_path_delivery(tmp_path, monkeypatch):
    from pathlib import Path

    from cleo.integrations.harnesses import claude

    monkeypatch.setattr(claude, "CLAUDE_MESSAGE_BUFFER_BYTES", 100_000)

    async def scenario():
        task = Task(tmp_path, monkeypatch)
        await task.start(_runs())
        picture = Path(__file__).resolve().parents[2] / "ui/public/cleo.png"
        chip = {"name": picture.name, "path": str(picture), "size": picture.stat().st_size,
                "mimeType": "image/png"}
        await task.service.steer_run(thread_id="task", run_id="run-1", request_id="large",
                                     text="compare", attachments=[chip])
        await task.until(lambda: len(task.client.written) == 1)
        assert task.client.written[0]["message"]["content"] == (
            f"compare\n\nAttached local files:\n- {picture}"
        )
        await task.feed(_ran(), *task.client.replay(0))
        await task.until(lambda: task.status("large") == "received")
        await task.feed(_says("OK"), _result("OK"))
        await asyncio.wait_for(task.run, 3)
        history = await task.service.load_thread(thread_id="task")
        item, = [item for item in history["items"] if item.get("steer")]
        assert item["content"] == "compare"
        assert item["steer"]["imagesAsPaths"] is True
        assert item["attachments"] == [chip]
        assert len(task.client.written) == 1

    asyncio.run(scenario())


def test_claude_size_policy_counts_base64_and_the_combined_message(monkeypatch):
    from cleo.integrations.harnesses.claude import _steer_needs_paths

    monkeypatch.delenv("CLAUDE_CODE_USE_BEDROCK", raising=False)
    assert not _steer_needs_paths("test", [{"size": 6_000_000}])
    assert _steer_needs_paths("test", [{"size": 7_500_001}])
    assert _steer_needs_paths("test", [{"size": 6_000_000}] * 5)
    monkeypatch.setenv("CLAUDE_CODE_USE_BEDROCK", "1")
    assert _steer_needs_paths("test", [{"size": 4_000_000}])
    assert not _steer_needs_paths("test", [{"size": 3_000_000}])
