"""Cold latest-page benchmark using an isolated synthetic Codex journal.

Run from the repository with .venv/bin/python scripts/bench_native_page.py [backend_root].
Every sample uses a new store, no prior page, and a single page query. No model is called.
The OS may retain file pages. The benchmark does not measure rendering or Git.
"""

import json
import os
import statistics
import sys
import tempfile
import time
from contextlib import nullcontext
from pathlib import Path


def seed(root, name, turns, tools):
    from cleo.sessions.store import SessionStore

    scope = dict(session_id=name, space="productivity", project="bench")
    store = SessionStore(root / "memory")
    store.create_session(**scope, provider="codex", owner_type="user", native_session_id=name)
    store.update_manifest(name, native_history="codex")
    path = root / "codex" / "sessions" / f"rollout-{name}.jsonl"
    path.parent.mkdir(parents=True, exist_ok=True)

    def write(payload):
        stream.write(json.dumps({"type": "response_item", "payload": payload}) + "\n")

    def message(role, text):
        write({"type": "message", "role": role, "content": [{"type": "text", "text": text}]})
        return {"type": role + "_message", "actor": role, "content": text}

    with path.open("w", encoding="utf-8") as stream:
        for i in range(turns):
            events = [message("user", f"{name} question {i}")]
            for _ in range(tools):
                write({"type": "function_call_output", "output": "test " * 55})
                events.append({"type": "status", "actor": "codex",
                               "data": {"provider_event_type": "sample"}})
            events += [message("assistant", f"{name} answer {i} " + "A short paragraph. " * 18),
                       {"type": "session_completed", "actor": "system"}]
            store.append_events(**scope, events=events)
    return path.stat().st_size


def measure(root, name, turns, tools):
    from cleo.desktop.timeline import TimelineIndex, _ordering
    from cleo.sessions.store import SessionStore

    size = seed(root, name, turns, tools)
    samples = []
    for _ in range(9):
        _ordering.cache_clear()
        store = SessionStore(root / "memory")
        manifest = store.load_manifest(name)
        start = time.perf_counter()
        index = TimelineIndex(store, manifest)
        # Older revisions only have the direct page reader.
        reader = (index.snapshot(windowed=True) if hasattr(index, "snapshot")
                  else nullcontext(index))
        with reader:
            page = index.page()
        samples.append((time.perf_counter() - start) * 1000)
        assert page["total"] == turns * 2 and len(page["items"]) == min(80, turns * 2)
        assert page["items"][-1]["content"].startswith(f"{name} answer {turns - 1} ")
        assert not index.path.exists()
    return {"events": manifest["last_event_seq"], "transcript_bytes": size,
            "median_ms": round(statistics.median(samples), 2)}


if __name__ == "__main__":
    sys.path.insert(0, str(Path(sys.argv[1] if len(sys.argv) > 1 else ".").resolve()))
    with tempfile.TemporaryDirectory(prefix="cleo-native-page-") as folder:
        root = Path(folder)
        os.environ.update(CODEX_HOME=str(root / "codex"), CLAUDE_CONFIG_DIR=str(root / "claude"),
                          CLEO_HOME=str(root / "home"))
        for case in [("short", 6, 14), ("native", 60, 62), ("long", 100, 158)]:
            print(case[0], json.dumps(measure(root, *case)))
