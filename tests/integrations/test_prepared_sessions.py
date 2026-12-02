"""Sessions opened for a new task before it is created (#183)."""

from __future__ import annotations

import asyncio

import pytest

from cleo.harnesses import AgentAdapter, ProviderSession, SessionOptions
from cleo.harnesses import service as harness_service


class CountingProvider:
    """Opens numbered sessions, optionally held until ``gate`` is set."""

    provider_type = "fake"

    def __init__(self, name: str = "fake", *, fail: bool = False) -> None:
        self.name = name
        self.fail = fail
        self.opened: list[tuple[str, str | None, SessionOptions | None]] = []
        self.closed: list[str] = []
        self.gate: asyncio.Event | None = None

    async def create_session(self, project_path, model=None, *, launch_options=None):
        self.opened.append((project_path, model, launch_options))
        if self.gate is not None:
            await self.gate.wait()
        if self.fail:
            raise RuntimeError("harness did not start")
        return ProviderSession(id=f"{self.name}-{len(self.opened)}", native_id=None)

    async def close(self, session_id):
        self.closed.append(session_id)


def test_a_task_takes_the_session_opened_for_its_draft(tmp_path):
    async def scenario():
        adapter = AgentAdapter(tmp_path)
        provider = CountingProvider()
        adapter.register(provider)
        options = SessionOptions(model="m", approval_mode="review")
        assert await adapter.prepare_session("fake", str(tmp_path), "m", options=options)
        # Asked again with the same draft: nothing more is opened.
        assert not await adapter.prepare_session("fake", str(tmp_path), "m", options=options)
        assert len(provider.opened) == 1
        session = await adapter.create_session("fake", str(tmp_path), "m", options=options)
        assert len(provider.opened) == 1
        assert adapter._sessions[session.id].provider_session_id == "fake-1"
        assert adapter._store.load_manifest(session.id)["provider"] == "fake"
        # Taken once only: the next task opens its own.
        await adapter.create_session("fake", str(tmp_path), "m", options=options)
        assert len(provider.opened) == 2
        await adapter.aclose()
        assert sorted(provider.closed) == ["fake-1", "fake-2"]

    asyncio.run(scenario())


def test_nothing_is_persisted_for_a_draft_never_sent(tmp_path):
    async def scenario():
        adapter = AgentAdapter(tmp_path)
        provider = CountingProvider()
        adapter.register(provider)
        await adapter.prepare_session("fake", str(tmp_path), "m")
        assert adapter._sessions == {}
        assert adapter._store.list_sessions() == []
        await adapter.aclose()
        assert provider.closed == ["fake-1"]

    asyncio.run(scenario())


def test_a_session_opened_for_other_choices_is_not_taken(tmp_path):
    async def scenario():
        adapter = AgentAdapter(tmp_path)
        provider = CountingProvider()
        adapter.register(provider)
        await adapter.prepare_session("fake", str(tmp_path), "m",
                                      options=SessionOptions(model="m", effort="low"))
        session = await adapter.create_session("fake", str(tmp_path), "m",
                                               options=SessionOptions(model="m", effort="high"))
        assert adapter._sessions[session.id].provider_session_id == "fake-2"
        await adapter.create_session("fake", str(tmp_path), "other")
        assert len(provider.opened) == 3
        await adapter.aclose()
        assert "fake-1" in provider.closed

    asyncio.run(scenario())


def test_a_send_during_the_opening_waits_for_it_instead_of_opening_twice(tmp_path):
    async def scenario():
        adapter = AgentAdapter(tmp_path)
        provider = CountingProvider()
        provider.gate = asyncio.Event()
        adapter.register(provider)
        preparing = asyncio.create_task(adapter.prepare_session("fake", str(tmp_path), "m"))
        await asyncio.sleep(0)
        creating = asyncio.create_task(adapter.create_session("fake", str(tmp_path), "m"))
        await asyncio.sleep(0)
        provider.gate.set()
        session = await creating
        await preparing
        assert len(provider.opened) == 1
        assert adapter._sessions[session.id].provider_session_id == "fake-1"
        await adapter.aclose()

    asyncio.run(scenario())


def test_a_failed_opening_is_forgotten_and_the_task_opens_its_own(tmp_path):
    async def scenario():
        adapter = AgentAdapter(tmp_path)
        provider = CountingProvider(fail=True)
        adapter.register(provider)
        with pytest.raises(RuntimeError):
            await adapter.prepare_session("fake", str(tmp_path), "m")
        assert adapter._prepared == []
        provider.fail = False
        session = await adapter.create_session("fake", str(tmp_path), "m")
        assert adapter._sessions[session.id].provider_session_id == "fake-2"
        await adapter.aclose()

    asyncio.run(scenario())


def test_older_drafts_and_expired_sessions_are_closed(tmp_path, monkeypatch):
    monkeypatch.setattr(harness_service, "PREPARED_SESSION_SECONDS", 0.05)

    async def scenario():
        adapter = AgentAdapter(tmp_path)
        provider = CountingProvider()
        adapter.register(provider)
        for model in ("a", "b", "c"):
            await adapter.prepare_session("fake", str(tmp_path), model)
        await asyncio.sleep(0)
        await asyncio.sleep(0)
        assert provider.closed == ["fake-1"]
        await asyncio.sleep(0.1)
        await asyncio.sleep(0)
        assert sorted(provider.closed) == ["fake-1", "fake-2", "fake-3"]
        assert adapter._prepared == []
        await adapter.aclose()

    asyncio.run(scenario())


def test_a_replaced_provider_does_not_hand_out_what_the_old_one_opened(tmp_path):
    async def scenario():
        adapter = AgentAdapter(tmp_path)
        old = CountingProvider()
        adapter.register(old)
        await adapter.prepare_session("fake", str(tmp_path), "m")
        new = CountingProvider()
        adapter.register(new, replace=True)
        session = await adapter.create_session("fake", str(tmp_path), "m")
        assert adapter._sessions[session.id].provider is new
        await adapter.aclose()
        assert old.closed == ["fake-1"]

    asyncio.run(scenario())
