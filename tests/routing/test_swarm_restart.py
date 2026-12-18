"""Exercise the actual SQLite lease across process exit, with no model or network."""

from __future__ import annotations

import asyncio
import os
import subprocess
import sys
from pathlib import Path
from types import SimpleNamespace

from cleo.routing.swarm import list_swarms, retry_swarm, run_swarm
from cleo.sessions.store import SessionStore


def coordinator(root: Path, worker):
    return SimpleNamespace(store=SessionStore(root), parent_session_id="root",
                           state_path=root / ".routing", swarm_enabled=True, run_worker=worker)


def interrupted(root: Path):
    async def worker(prompt, *, part, **kwargs):
        if part == "aggregate":
            os._exit(76)  # No teardown, finally clause or explicit cancellation.
        return {"status": "completed", "response": part + " complete"}

    service = coordinator(root, worker)
    service.store.create_session(session_id="root", space="productivity", project="p",
                                 provider="test", owner_type="user", cwd=str(root))
    first = [{"id": f"inspect{i}", "prompt": "Inspect"} for i in range(257)]
    join = {"id": "aggregate", "prompt": "Merge", "after": [task["id"] for task in first]}
    last = [{"id": f"verify{i}", "prompt": "Verify", "after": ["aggregate"]} for i in range(101)]
    asyncio.run(run_swarm(service, [*first, join, *last], concurrency=64, goal="Test recovery"))


def test_resume_only_unfinished_tasks_after_process_exit(tmp_path):
    child = subprocess.run([
        sys.executable, "-c",
        "import runpy, sys; from pathlib import Path; "
        "runpy.run_path(sys.argv[1])['interrupted'](Path(sys.argv[2]))",
        str(Path(__file__).resolve()), str(tmp_path),
    ], check=False, timeout=60)
    assert child.returncode == 76
    invoked = []

    async def worker(prompt, *, part, **kwargs):
        invoked.append(part)
        assert "Test recovery" in prompt
        if part == "aggregate":
            assert "inspect0 complete" in prompt and "inspect256 complete" in prompt
        else:
            assert "aggregate complete" in prompt
        return {"status": "completed", "response": part + " complete"}

    service = coordinator(tmp_path, worker)
    run, = list_swarms(service.state_path, "root")
    assert run["status"] == "cancelled"
    assert sum(row["status"] == "completed" for row in run["tasks"]) == 257
    result = asyncio.run(retry_swarm(service, run["id"]))
    assert result["status"] == "completed" and len(result["tasks"]) == 359
    assert invoked[0] == "aggregate" and len(invoked) == 102
    assert set(invoked[1:]) == {f"verify{i}" for i in range(101)}
