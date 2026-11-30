from __future__ import annotations

import hashlib
import json
import os
import shutil
import subprocess
from pathlib import Path

import pytest

pytestmark = pytest.mark.skipif(os.name != "nt", reason="The uninstaller is Windows-only.")
SCRIPT = Path(__file__).resolve().parents[2] / "scripts" / "uninstall.ps1"


@pytest.fixture
def desktop(tmp_path: Path):
    local = tmp_path / "local" / "Cleo"
    roaming = tmp_path / "roaming" / "Cleo"
    install = tmp_path / "local" / "Programs" / "Cleo"
    plan = '{"schema": 1, "version": "0.4.1"}'
    key = hashlib.sha256(plan.encode("utf-8")).hexdigest()
    files = {
        install / "resources" / "runtime-plan.json": plan,
        install / "install.json": json.dumps({"app": "Cleo", "version": "0.4.1"}),
        install / "Cleo.exe": "installed program",
        roaming / "evolution" / "builds" / "old" / "Cleo" / "Cleo.exe": "old program",
        roaming / "evolution" / "downloads" / "old.zip": "old download",
        roaming / "evolution" / "state.json": json.dumps({"active": "old"}),
        roaming / "evolution" / "source" / "draft.py": "uncommitted user work",
        roaming / "evolution" / "source-history-old" / "saved.py": "saved user work",
        roaming / "config" / "cleo.json": "legacy settings",
        # The runtime this installation's plan digests to: provably this installation's.
        local / "runtimes" / "online" / key / "python" / "python.exe": "managed runtime",
        # The launch registry says this installation started with it; without it nothing is provable.
        local / "runtimes" / "online" / "installations.json": json.dumps({"schema": 1, "installations": {
            str(install / "resources"): {"key": key}}}),
        local / "config" / "cleo.json": "current settings",
        local / "data" / "sessions.json": "latest conversation",
        local / "memory" / "MEMORY.md": "personal memory",
        local / "workspace" / "project.txt": "user project",
        tmp_path / "neighbor" / "sentinel": "unrelated data",
    }
    for path, content in files.items():
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(content, encoding="utf-8")
    env = {**os.environ, "APPDATA": str(roaming.parent), "LOCALAPPDATA": str(local.parent)}
    return install, roaming, local, files, env


def owned_runtime(files: dict) -> Path:
    """The runtime the fixture installation's plan names, located from the fixture's own file table."""
    return next(path for path in files if path.name == "python.exe" and "online" in path.parts).parent.parent


def uninstall(install: Path, env: dict[str, str], *options: str):
    """Purpose: Run the real uninstaller against an isolated installation fixture.
    Input: Fixture installation, environment and optional uninstall flags.
    Output: Exit status and strictly decoded UTF-8 stdout/stderr.
    """
    return subprocess.run(
        ["powershell.exe", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass",
         "-File", str(SCRIPT), "-InstallRoot", str(install), *options],
        env=env, capture_output=True, text=True, encoding="utf-8", timeout=30,
    )


@pytest.mark.parametrize("purge", [False, True])
def test_uninstall_cleans_programs_and_respects_user_data(desktop, purge: bool) -> None:
    install, roaming, local, files, env = desktop
    result = uninstall(install, env, *(["-PurgeData"] if purge else []))
    assert result.returncode == 0, result.stdout + result.stderr
    removed = [install, roaming / "evolution" / "builds",
               roaming / "evolution" / "downloads", roaming / "evolution" / "state.json"]
    if purge:
        removed.extend([local / "runtimes", roaming, local])
    else:
        # Shared online runtimes stay (#141): nothing proves every installation using them is gone.
        assert owned_runtime(files).is_dir()
    for path in removed:
        assert not path.exists(), f"Uninstall left {path}"
    for path, content in files.items():
        if not any(path.is_relative_to(root) for root in removed):
            assert path.read_text(encoding="utf-8") == content


def test_uninstall_whatif_leaves_programs_and_both_data_roots_unchanged(desktop) -> None:
    install, _, _, files, env = desktop
    result = uninstall(install, env, "-PurgeData", "-WhatIf")
    assert result.returncode == 0, result.stdout + result.stderr
    for path, content in files.items():
        assert path.read_text(encoding="utf-8") == content


def test_uninstall_rejects_an_unmarked_installation_before_touching_data(desktop) -> None:
    install, _, _, files, env = desktop
    marker = install / "install.json"
    marker.unlink()
    result = uninstall(install, env, "-PurgeData")
    assert result.returncode != 0
    assert "unmarked" in result.stderr
    for path, content in files.items():
        if path != marker:
            assert path.read_text(encoding="utf-8") == content


@pytest.mark.parametrize("code_page", [936, 1252])
def test_uninstall_diagnostics_are_utf8_under_legacy_console_encoding(desktop, code_page):
    """Purpose: Preserve readable rejection diagnostics under desktop console encodings.
    Input: Isolated installation fixture and an inherited legacy console code page.
    Output: Strict UTF-8 diagnostics including the original Unicode path; data untouched.
    """
    install, _, _, files, env = desktop
    unmarked = install.parent / "Cleo 测试"
    unmarked.mkdir()
    script = str(SCRIPT).replace("'", "''")
    target = str(unmarked).replace("'", "''")
    command = (
        f"[Console]::OutputEncoding = [System.Text.Encoding]::GetEncoding({code_page}); "
        f"& '{script}' -InstallRoot '{target}' -PurgeData"
    )
    result = subprocess.run(
        ["powershell.exe", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass",
         "-Command", command], env=env, capture_output=True, timeout=30,
    )
    assert result.returncode != 0
    error = result.stderr.decode("utf-8")
    assert "unmarked" in error
    assert "Cleo 测试" in error
    for path, content in files.items():
        assert path.read_text(encoding="utf-8") == content


def test_uninstall_rejects_linked_program_storage_before_deleting_anything(desktop) -> None:
    install, roaming, local, files, env = desktop
    link = roaming / "evolution" / "builds" / "linked"
    link_env = {**env, "TEST_LINK": str(link), "TEST_TARGET": str(local / "workspace")}
    subprocess.run(
        ["powershell.exe", "-NoProfile", "-NonInteractive", "-Command",
         "New-Item -ItemType Junction -Path $env:TEST_LINK -Target $env:TEST_TARGET"],
        env=link_env, check=True, capture_output=True,
    )
    try:
        result = uninstall(install, env)
        assert result.returncode != 0
        assert "link" in result.stderr.lower()
        for path, content in files.items():
            assert path.read_text(encoding="utf-8") == content
    finally:
        link.rmdir()


@pytest.mark.parametrize("managed", ["evolution", "runtime"])
def test_uninstall_stops_retained_program_processes_only(desktop, managed: str) -> None:
    """A retained program is stopped; a process running from a shared online runtime is not (#141)."""
    install, roaming, local, files, env = desktop
    node = shutil.which("node")
    if not node:
        pytest.skip("Node is needed for the standalone test process")
    executable = (roaming / "evolution" / "builds" / "old" / "Cleo" / "Cleo.exe"
                  if managed == "evolution" else owned_runtime(files) / "python" / "python.exe")
    shutil.copyfile(node, executable)
    processes = []
    try:
        for command in (executable, node):
            process = subprocess.Popen(
                [str(command), "-e", "console.log('ready'); setInterval(() => {}, 1000)"],
                stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                creationflags=subprocess.CREATE_NO_WINDOW,
            )
            processes.append(process)
            assert process.stdout.readline().strip() == b"ready"
        result = uninstall(install, env)
        assert result.returncode == 0, (
            result.stdout + result.stderr + f"\nManaged process exit: {processes[0].poll()}"
        )
        if managed == "evolution":
            assert processes[0].poll() is not None, "Retained program was not stopped"
        else:
            assert processes[0].poll() is None, "A process from a shared runtime was stopped"
        assert processes[1].poll() is None, "An unrelated process was stopped"
    finally:
        for process in processes:
            if process.poll() is None:
                process.terminate()
            process.wait(timeout=10)
            process.stdout.close()
            process.stderr.close()


def test_uninstall_keeps_every_shared_runtime_and_removes_only_its_own_snapshots(desktop) -> None:
    """Purpose: Without -PurgeData, online runtimes stay whatever the registry, pending records or installers say,
    because unregistered older installations may share them (#141); the removed programs' snapshots go.
    """
    install, roaming, local, files, env = desktop
    alpha = roaming.parent / "Cleo Alpha" / "evolution" / "builds" / "official-a" / "Cleo" / "resources"
    alpha.mkdir(parents=True)
    online = local / "runtimes" / "online"
    other = online / hashlib.sha256(b"another installation").hexdigest()
    (other / "python").mkdir(parents=True)
    (online / ".install-abc").mkdir()
    alpha_namespace = hashlib.sha256(str(alpha).encode("utf-8")).hexdigest()[:24]
    own_namespace = hashlib.sha256(str(install / "resources").encode("utf-8")).hexdigest()[:24]
    for namespace in (alpha_namespace, own_namespace):
        (local / "runtimes" / namespace).mkdir(parents=True)
    result = uninstall(install, env)
    assert result.returncode == 0, result.stdout + result.stderr
    assert owned_runtime(files).is_dir() and other.is_dir() and (online / ".install-abc").is_dir()
    assert (online / "installations.json").exists()
    assert (local / "runtimes" / alpha_namespace).is_dir()
    assert not (local / "runtimes" / own_namespace).exists()
    assert not install.exists()
    assert "Preserved shared Cleo runtimes" in result.stdout


def test_uninstall_purge_still_removes_every_runtime(desktop) -> None:
    install, _, local, _, env = desktop
    result = uninstall(install, env, "-PurgeData")
    assert result.returncode == 0, result.stdout + result.stderr
    assert not (local / "runtimes").exists()
