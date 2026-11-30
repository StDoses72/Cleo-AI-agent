"""Run the desktop backend with controllable stand-in harnesses (#183, #210).

A ``BENCH_TRACE`` wrapper for ``scripts/bench_desktop_latency.py``: it replaces every configured
harness with a stand-in that takes fixed times, then starts ``cleo.desktop.server``. The backend's
own paths (opening and resuming sessions, ``prepare_thread``, history sync, timing) run as usual,
so the same numbers can be taken on two checkouts without sending real messages.

Times (milliseconds, from the environment):
  BENCH_FAKE_OPEN_MS    starting the harness and opening or resuming a session (default 3000)
  BENCH_FAKE_ACCEPT_MS  from the turn request to the harness acknowledging it (default 200)
  BENCH_FAKE_FIRST_MS   from the acknowledgement to the first reply event (default 800)
  BENCH_FAKE_DONE_MS    from the first reply event to the end of the turn (default 300)

Usage:
  BENCH_TRACE=scripts/bench_fake_harness.py BENCH_TRACE_LOG=/tmp/bench.log \\
    python scripts/bench_desktop_latency.py <backend_root> <home> <workdir> <codex|claude>
"""
from __future__ import annotations

import asyncio
import os
import sys
import uuid

# The bench runs this file from the checkout being measured.
sys.path.insert(0, os.getcwd())


def _seconds(name: str, default: int) -> float:
    return int(os.environ.get(name, default)) / 1000


class StandInHarness:
    """Answers "OK" to every message after the configured delays; keeps no history."""

    def __init__(self, name: str, provider_type: str) -> None:
        from cleo.harnesses.capabilities import PROVIDER_CAPABILITIES

        self.name = name
        self.provider_type = provider_type
        self.capabilities = PROVIDER_CAPABILITIES.get(provider_type, frozenset())
        self._options: dict[str, object] = {}

    async def _open(self, native_id: str | None):
        from cleo.harnesses.provider import ProviderSession

        await asyncio.sleep(_seconds("BENCH_FAKE_OPEN_MS", 3000))
        native = native_id or f"stand-in-{uuid.uuid4().hex[:12]}"
        return ProviderSession(id=native, native_id=native)

    async def create_session(self, project_path, model=None, **_kwargs):
        return await self._open(None)

    async def resume_session(self, native_session_id, project_path, model=None, **_kwargs):
        return await self._open(native_session_id)

    async def prompt(self, session_id, prompt, on_event=None):
        from cleo.harnesses.models import AgentEvent, emit_event
        from cleo.harnesses.provider import ProviderTurn

        turn_id = uuid.uuid4().hex[:12]
        await asyncio.sleep(_seconds("BENCH_FAKE_ACCEPT_MS", 200))
        if self.provider_type == "codex_sdk":
            await emit_event(on_event, AgentEvent(provider=self.name, type="runtime_turn_started",
                                                  data={"native_turn_id": turn_id}))
        await asyncio.sleep(_seconds("BENCH_FAKE_FIRST_MS", 800))
        chunk = AgentEvent(provider=self.name, type="assistant_message_chunk", text="OK",
                           data={"provider_event_type": "stream", "payload": {
                               "stream": "message", "phase": "final_answer", "itemId": turn_id}})
        await emit_event(on_event, chunk)
        await asyncio.sleep(_seconds("BENCH_FAKE_DONE_MS", 300))
        return ProviderTurn(native_session_id=session_id, turn_id=turn_id, status="completed",
                            response="OK", error=None, events=(chunk,))

    def session_options(self, session_id):
        from cleo.harnesses.control import SessionOptions

        return SessionOptions(**self._options.get(session_id, {}))

    async def update_session_options(self, session_id, **changes):
        current = self._options.setdefault(session_id, {})
        current.update({key: value for key, value in changes.items() if value is not None})
        return self.session_options(session_id)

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

    async def read_native_turns(self, _native_id):
        return ()

    def native_turn_events(self, _turn):
        return None

    async def list_models(self, project_path="."):
        return ()

    async def account_status(self):
        from cleo.harnesses.control import HarnessAccount

        return HarnessAccount(authenticated=True)

    async def cancel(self, _session_id):
        pass

    async def close(self, session_id):
        self._options.pop(session_id, None)


def main() -> None:
    from cleo.integrations.harnesses import factory

    def create_provider(name, settings, **_kwargs):
        return StandInHarness(name, settings.type)

    factory.create_provider = create_provider
    from cleo.desktop.server import main as serve

    serve()


if __name__ == "__main__":
    main()
