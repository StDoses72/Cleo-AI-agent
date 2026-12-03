"""Time opening Codex task sessions the way the desktop does, with the real CLI (#183).

No model is called. A fresh CODEX_HOME and CLEO_HOME live in a temporary directory, Cleo's own
MCP servers (memory, computer) are configured as in the desktop, and each case runs ROUNDS times:

  create  a new task with "you approve" permissions: create_session, then the permission update
          the desktop applies right after (create_thread)
  resume  a saved task with "you approve": resume_session with its saved options (the first
          message after a restart or a release)

Each line gives the median and all times in ms, and how many app-servers each open started.

Usage (from the checkout to measure; its ``cleo`` package is imported):
  CLEO_CODEX_BIN=<codex> python <this repo>/scripts/bench_codex_open.py [rounds]
A checkout whose adapter takes no launch options is measured as it behaves (create, then update).
"""
from __future__ import annotations

import asyncio
import os
import statistics
import sys
import tempfile
import time
from pathlib import Path

ROOT = tempfile.mkdtemp(prefix="cleo-codex-open-")
os.environ["CODEX_HOME"] = os.path.join(ROOT, "codex")
os.environ["CLEO_HOME"] = os.path.join(ROOT, "cleo")
# Run from inside Cleo, the desktop's absolute configuration paths would be inherited (#231).
os.environ["CLEO_CONFIG_PATH"] = os.path.join(ROOT, "cleo", "config", "cleo.json")
os.environ["CLEO_HARNESSES_CONFIG_PATH"] = os.path.join(ROOT, "cleo", "config", "harnesses.json")
os.makedirs(os.environ["CODEX_HOME"])
sys.path.insert(0, os.getcwd())
ROUNDS = int(sys.argv[1]) if len(sys.argv) > 1 else 5


async def save_rollout(runtime) -> None:
    """Give a never-run thread a saved rollout (one injected item) so it can be resumed later."""
    from openai_codex.generated.v2_all import ThreadInjectItemsResponse

    await runtime.client._client.request("thread/inject_items", {
        "threadId": runtime.thread.id,
        "items": [{"type": "message", "role": "user",
                   "content": [{"type": "input_text", "text": "bench"}]}],
    }, response_model=ThreadInjectItemsResponse)


async def main() -> None:
    from cleo.harnesses import AgentAdapter
    from cleo.harnesses.control import SessionOptions
    from cleo.integrations.harnesses.codex import CodexProvider
    from cleo.integrations.harnesses.memory import MemoryMcp
    from cleo.sessions.store import SessionStore

    work = tempfile.mkdtemp(prefix="work-", dir=ROOT)
    memory_root = Path(ROOT) / "memory"
    memory_root.mkdir()
    memory = MemoryMcp(memory_root, None, computer_config_path=Path(ROOT) / "computer-use.json")
    provider = CodexProvider(None, memory_mcp=memory)
    spawned = []
    launch = provider._client_with_approvals

    def counted(*args, **kwargs):
        spawned.append(1)
        return launch(*args, **kwargs)

    provider._client_with_approvals = counted
    store = SessionStore(memory_root)
    adapter = AgentAdapter(work, session_store=store)
    adapter.register(provider)
    options = SessionOptions(approval_mode="user", sandbox="workspace-write")
    create, resume, spawns = [], [], {"create": [], "resume": []}
    for _ in range(ROUNDS):
        spawned.clear()
        started = time.perf_counter()
        try:
            session = await adapter.create_session("codex", work, options=options)
        except TypeError:
            # A checkout whose adapter takes no launch options.
            session = await adapter.create_session("codex", work)
        await adapter.update_session_options(session.id, approval_mode="user",
                                             sandbox="workspace-write")
        create.append((time.perf_counter() - started) * 1000)
        spawns["create"].append(len(spawned))
        # A reconnect may have replaced the thread; the provider keeps it under the session id.
        runtime = provider._sessions[adapter._sessions[session.id].provider_session_id]
        native = runtime.thread.id
        await save_rollout(runtime)
        await adapter.close(session.id)
        reopened = AgentAdapter(work, session_store=store)
        reopened.register(provider)
        spawned.clear()
        started = time.perf_counter()
        handle = await reopened.resume_session("codex", native, work)
        resume.append((time.perf_counter() - started) * 1000)
        spawns["resume"].append(len(spawned))
        await reopened.close(handle.id)
    for name, values in (("create", create), ("resume", resume)):
        print(f"{name}: median {statistics.median(values):.0f} ms "
              f"[{', '.join(f'{value:.0f}' for value in values)}], "
              f"app-servers per open {sorted(set(spawns[name]))}")


if __name__ == "__main__":
    asyncio.run(main())
