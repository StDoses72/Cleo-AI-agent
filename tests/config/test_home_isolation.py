"""A process started below the desktop backend that picks another CLEO_HOME stays out of the desktop's data (#231)."""

from __future__ import annotations

import hashlib
import json
import os
import subprocess
import sys
import textwrap
from pathlib import Path

from cleo.config.settings import PROJECT_ROOT, _create_default_config

# What the desktop backend hands its children (ui/electron/backend.mjs, withinHome; the Electron
# side is covered in ui/electron/backend.test.mjs): the configuration named relative to CLEO_HOME.
DESKTOP_CONFIG = os.path.join("config", "cleo.json")
DESKTOP_HARNESSES = os.path.join("config", "harnesses.json")

# A benchmark as an agent writes one: it only moves CLEO_HOME, then saves a session for a
# scratch repository and a model connection, the two kinds of record that reached the desktop.
BENCHMARK = textwrap.dedent("""
    import json, sys
    from cleo.config.settings import settings
    from cleo.desktop.configuration import create_model_connection
    from cleo.sessions.store import SessionStore

    store = SessionStore(settings.MEMORY_DIR, settings.SESSION_INDEX_PATH)
    store.create_session(session_id="agent_bench", space="productivity", project="repo",
                         provider="codex", owner_type="agent", cwd=sys.argv[1])
    create_model_connection(settings.PROFILE_DIR, {
        "displayName": "Stub", "provider": "openai", "apiKey": "stub",
        "baseUrl": "http://127.0.0.1:9/v1", "models": ["stub-chat"]})
    print(json.dumps({"config": str(settings.PROFILE_DIR), "memory": str(settings.MEMORY_DIR)}))
""")


def _home(root: Path) -> Path:
    _create_default_config(root / "config" / "cleo.json")
    (root / "memory").mkdir(parents=True)
    return root


def _snapshot(root: Path) -> dict[str, str]:
    return {
        str(path.relative_to(root)): hashlib.sha256(path.read_bytes()).hexdigest()
        for path in sorted(root.rglob("*")) if path.is_file()
    }


def test_a_benchmark_that_moves_cleo_home_leaves_the_desktop_data_unchanged(tmp_path: Path) -> None:
    desktop = _home(tmp_path / "desktop")
    bench = _home(tmp_path / "bench")
    repo = tmp_path / "repo"
    repo.mkdir()
    before = _snapshot(desktop)

    inherited = {**os.environ, "CLEO_HOME": str(desktop), "CLEO_CONFIG_PATH": DESKTOP_CONFIG,
                 "CLEO_HARNESSES_CONFIG_PATH": DESKTOP_HARNESSES, "PYTHONPATH": str(PROJECT_ROOT)}
    result = subprocess.run(
        [sys.executable, "-c", BENCHMARK, str(repo)], env={**inherited, "CLEO_HOME": str(bench)},
        cwd=tmp_path, capture_output=True, text=True, timeout=120, check=False,
    )

    assert result.returncode == 0, result.stderr
    paths = json.loads(result.stdout.strip().splitlines()[-1])
    assert Path(paths["config"]).is_relative_to(bench.resolve())
    assert Path(paths["memory"]).is_relative_to(bench.resolve())
    assert _snapshot(desktop) == before
    saved = json.loads((bench / "config" / "cleo.json").read_text(encoding="utf-8"))
    assert any(profile.get("display_name") == "Stub" for profile in saved["profiles"]["agents"].values())
    assert list(bench.rglob("agent_bench/manifest.json"))


def test_tests_never_inherit_the_desktop_data_home() -> None:
    # tests/conftest.py drops these before cleo.config.settings is imported.
    assert not {"CLEO_HOME", "CLEO_CONFIG_PATH", "CLEO_HARNESSES_CONFIG_PATH"} & set(os.environ)
