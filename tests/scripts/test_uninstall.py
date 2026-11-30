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


def owned_runtime(local: Path) -> Path:
    return next((local / "runtimes" / "online").iterdir())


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
               roaming / "evolution" / "downloads", roaming / "evolution" / "state.json",
               local / "runtimes"]
    if purge:
        removed.extend([roaming, local])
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
    install, roaming, local, _, env = desktop
    node = shutil.which("node")
    if not node:
        pytest.skip("Node is needed for the standalone test process")
    executable = (roaming / "evolution" / "builds" / "old" / "Cleo" / "Cleo.exe"
                  if managed == "evolution" else owned_runtime(local) / "python" / "python.exe")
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
        assert processes[0].poll() is not None, "Retained program was not stopped"
        assert processes[1].poll() is None, "An unrelated process was stopped"
    finally:
        for process in processes:
            if process.poll() is None:
                process.terminate()
            process.wait(timeout=10)
            process.stdout.close()
            process.stderr.close()


def test_uninstall_keeps_runtimes_another_existing_installation_uses(desktop) -> None:
    """Purpose: The runtimes root is shared with the other channel and other script installs (#141).
    Input: A registry naming this installation, the Alpha channel's retained program and a vanished one,
    plus a runtime of unknown ownership.
    Output: Only this installation's runtime and snapshot namespace go; the rest stays.
    """
    install, roaming, local, files, env = desktop
    alpha = roaming.parent / "Cleo Alpha" / "evolution" / "builds" / "official-a" / "Cleo" / "resources"
    alpha.mkdir(parents=True)
    online = local / "runtimes" / "online"
    keys = {name: hashlib.sha256(name.encode()).hexdigest() for name in ("this", "alpha", "gone", "unknown")}
    for key in keys.values():
        (online / key / "python").mkdir(parents=True)
        (online / key / "ready.json").write_text(json.dumps({"key": key}), encoding="utf-8")
    alpha_namespace = hashlib.sha256(str(alpha).encode("utf-8")).hexdigest()[:24]
    own_namespace = hashlib.sha256(str(install / "resources").encode("utf-8")).hexdigest()[:24]
    for namespace in (alpha_namespace, own_namespace):
        (local / "runtimes" / namespace).mkdir(parents=True)
    (online / "installations.json").write_text(json.dumps({"schema": 1, "installations": {
        str(install / "resources"): {"key": keys["this"]},
        str(alpha): {"key": keys["alpha"]},
        str(install.parent / "Elsewhere" / "resources"): {"key": keys["gone"]},
    }}), encoding="utf-8")
    result = uninstall(install, env)
    assert result.returncode == 0, result.stdout + result.stderr
    for kept in ("alpha", "gone", "unknown"):
        assert (online / keys[kept] / "ready.json").exists(), kept
    assert (local / "runtimes" / alpha_namespace).is_dir()
    assert (online / "installations.json").exists()
    assert not (online / keys["this"]).exists()
    assert not (local / "runtimes" / own_namespace).exists()
    assert not owned_runtime_path(files).exists()
    assert not install.exists()
    assert "not proven" in result.stdout


def owned_runtime_path(files: dict) -> Path:
    return next(path for path in files if path.name == "python.exe" and "online" in path.parts).parent.parent


@pytest.mark.parametrize("registry", [None, "{broken"])
def test_uninstall_keeps_unknown_runtimes_and_their_processes_without_a_usable_registry(desktop, registry) -> None:
    """Purpose: A legacy custom installation's runtime is not this installation's to delete, registry or not."""
    install, _, local, files, env = desktop
    online = local / "runtimes" / "online"
    legacy = online / hashlib.sha256(b"legacy custom install").hexdigest()
    (legacy / "python").mkdir(parents=True)
    if registry is None:
        (online / "installations.json").unlink()
    else:
        (online / "installations.json").write_text(registry, encoding="utf-8")
    node = shutil.which("node")
    process = None
    if node:
        shutil.copyfile(node, legacy / "python" / "python.exe")
        process = subprocess.Popen([str(legacy / "python" / "python.exe"), "-e", "console.log('ready'); setInterval(() => {}, 1000)"],
                                   stdout=subprocess.PIPE, stderr=subprocess.PIPE, creationflags=subprocess.CREATE_NO_WINDOW)
        assert process.stdout.readline().strip() == b"ready"
    try:
        result = uninstall(install, env)
        assert result.returncode == 0, result.stdout + result.stderr
        assert legacy.is_dir()
        # Without a usable registry nothing proves who else shares even this installation's runtime.
        assert owned_runtime_path(files).is_dir()
        if process:
            assert process.poll() is None, "a process of another installation was stopped"
    finally:
        if process:
            process.terminate()
            process.wait(timeout=10)
            process.stdout.close()
            process.stderr.close()


def test_uninstall_without_a_registry_keeps_a_runtime_two_installations_share(desktop) -> None:
    """Purpose: An unregistered custom installation with the same plan still needs the shared runtime."""
    install, _, local, files, env = desktop
    (local / "runtimes" / "online" / "installations.json").unlink()
    other = install.parent / "Custom" / "resources"
    other.mkdir(parents=True)
    shutil.copyfile(install / "resources" / "runtime-plan.json", other / "runtime-plan.json")
    result = uninstall(install, env)
    assert result.returncode == 0, result.stdout + result.stderr
    assert (owned_runtime_path(files) / "python" / "python.exe").exists()
    assert not install.exists()


def test_uninstall_leaves_runtimes_and_the_shared_root_while_an_installer_works(desktop) -> None:
    install, _, local, files, env = desktop
    scratch = local / "runtimes" / "online" / ".install-abc" / "runtime"
    scratch.mkdir(parents=True)
    result = uninstall(install, env)
    assert result.returncode == 0, result.stdout + result.stderr
    assert scratch.is_dir()
    assert owned_runtime_path(files).is_dir()
    assert "storage cleanup is working" in result.stdout


def test_uninstall_leaves_runtimes_while_desktop_cleanup_holds_its_lock(desktop) -> None:
    install, _, local, files, env = desktop
    lock = local / "runtimes" / "online" / ".cleanup.lock"
    lock.write_text(json.dumps({"pid": os.getpid(), "at": "2026-11-30T00:00:00Z"}), encoding="utf-8")
    result = uninstall(install, env)
    assert result.returncode == 0, result.stdout + result.stderr
    assert owned_runtime_path(files).is_dir()
    assert lock.exists()


def test_uninstall_keeps_the_runtime_another_installation_was_upgraded_to(desktop) -> None:
    """Purpose: Another installation registered with A now plans B (upgraded in place, not started yet)."""
    install, _, local, files, env = desktop
    online = local / "runtimes" / "online"
    other = install.parent / "Custom" / "resources"
    other.mkdir(parents=True)
    shutil.copyfile(install / "resources" / "runtime-plan.json", other / "runtime-plan.json")
    shared = owned_runtime_path(files).name
    old = hashlib.sha256(b"older plan").hexdigest()
    (online / old / "python").mkdir(parents=True)
    (online / "installations.json").write_text(json.dumps({"schema": 1, "installations": {
        str(install / "resources"): {"key": shared}, str(other): {"key": old}}}), encoding="utf-8")
    result = uninstall(install, env)
    assert result.returncode == 0, result.stdout + result.stderr
    assert (online / shared).is_dir(), "the other installation's next start needs it"
    assert (online / old).is_dir()


def test_uninstall_keeps_a_runtime_another_installer_handed_out_but_has_not_published(desktop) -> None:
    """Purpose: An installer elsewhere prepared this same runtime and has not published its program yet (#141)."""
    install, _, local, files, env = desktop
    pending = local / "runtimes" / "online" / "pending"
    pending.mkdir(parents=True)
    from datetime import datetime, timezone
    (pending / "a.json").write_text(json.dumps({"schema": 1, "location": str(install.parent / "Custom" / "resources"),
        "key": owned_runtime_path(files).name, "createdAt": datetime.now(timezone.utc).isoformat()}), encoding="utf-8")
    result = uninstall(install, env)
    assert result.returncode == 0, result.stdout + result.stderr
    assert owned_runtime_path(files).is_dir()
    assert not install.exists()
