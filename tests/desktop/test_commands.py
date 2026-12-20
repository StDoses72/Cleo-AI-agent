from __future__ import annotations

import asyncio

import pytest

from cleo.desktop.commands import PRODUCTIVITY, Command, CommandContext, CommandRegistry
from cleo.desktop.service import PRODUCTIVITY_COMMANDS


def test_every_advertised_command_is_registered() -> None:
    advertised = {entry.split()[0] for entry in PRODUCTIVITY_COMMANDS}
    # These go through the turn hooks or the turn slot before registry dispatch.
    advertised -= {"/computeruse", "/create-workflow", "/swarm"}
    assert set(PRODUCTIVITY.names()) == advertised | {"/exit"}


def test_commands_that_need_an_argument_are_unknown_without_one() -> None:
    with pytest.raises(ValueError, match="^未知开发命令：/resume。输入 /help 查看命令。$"):
        PRODUCTIVITY.resolve("/resume", "")
    with pytest.raises(ValueError, match="^未知开发命令：/nope。"):
        PRODUCTIVITY.resolve("/nope", "x")
    assert PRODUCTIVITY.resolve("/exit", "") is PRODUCTIVITY.resolve("/quit", "")
    assert PRODUCTIVITY.resolve("/access", "") is PRODUCTIVITY.resolve("/effort", "")


def test_registry_runs_the_handler_with_the_context_and_rejects_duplicates() -> None:
    seen = []

    async def handler(context):
        seen.append((context.command, context.argument))

    registry = CommandRegistry([Command(("/a", "/b"), handler)], unknown="? {command}")
    asyncio.run(registry.run(CommandContext(None, {}, "/b", "x", None)))
    assert seen == [("/b", "x")]
    with pytest.raises(ValueError, match="duplicate command: /a"):
        CommandRegistry([Command(("/a",), handler), Command(("/a",), handler)], unknown="")


@pytest.mark.parametrize("command,method", [
    ("/cd", "create_session"), ("/fork", "fork_session"), ("/resume-native", "resume_session"),
])
def test_command_cannot_create_in_reserved_project(tmp_path, command, method):
    from types import SimpleNamespace
    from unittest.mock import AsyncMock

    from tests.desktop.test_service import FakeAdapter, _service

    async def scenario():
        service = _service(tmp_path)
        adapter = FakeAdapter(service.store)
        service._adapter_instance = adapter
        create = AsyncMock(side_effect=AssertionError("creation bypassed reservation"))
        setattr(adapter, method, create)
        project = "general" if command == "/cd" else "workspace"
        manifest = dict(id="origin", provider="codex", space="productivity", project=project)
        session = SimpleNamespace(project_path=str(tmp_path), project=project)
        argument = str(tmp_path / "workspace") if command == "/cd" else "native"
        with service._archive._reserve_project("productivity", "workspace"):
            with pytest.raises(ValueError, match="请稍后重试"):
                await PRODUCTIVITY.run(CommandContext(
                    service, manifest, command, argument, AsyncMock(), session, adapter,
                ))
        create.assert_not_awaited()

    asyncio.run(scenario())
