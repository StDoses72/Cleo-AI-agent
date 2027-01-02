"""Process-local MCP configuration. Never registers servers in user/project files."""

from __future__ import annotations

import json
import os
import sys
from dataclasses import dataclass, replace
from pathlib import Path
from typing import TYPE_CHECKING

from cleo.harnesses.context import ContextBinding
from cleo.harnesses.guidance import HostContext
from cleo.mcp import PROTOCOL_ARGS
from cleo.routing.scope import can_delegate, current_swarm_role

if TYPE_CHECKING:
    from acp.schema import McpServerStdio
    from openai_codex import CodexConfig


@dataclass(frozen=True)
class MemoryMcp:
    root: Path
    index_path: Path | None = None
    context: ContextBinding | None = None
    computer_config_path: Path | None = None

    def for_context(self, binding: ContextBinding) -> MemoryMcp:
        return replace(self, context=binding)

    @property
    def args(self) -> list[str]:
        # Bootstrap from an absolute source root even in unrelated project directories.
        source_root = str(Path(__file__).resolve().parents[3])
        bootstrap = (
            f"import sys; sys.path.insert(0, {source_root!r}); "
            "from cleo.mcp.memory_server import main; main()"
        )
        args = ["-I", "-B", "-c", bootstrap, *PROTOCOL_ARGS,
                "--memory-root", str(self.root.expanduser().resolve())]
        if self.index_path is not None:
            args.extend(["--session-index-path", str(self.index_path.expanduser().resolve())])
        # MCP hosts may filter inherited environment variables. Forward only custom
        # home paths so a sibling harness resolves the same data as the desktop.
        from cleo.integrations.harness_home import HOME_VARIABLES, external_home
        for family, variable in HOME_VARIABLES.items():
            if os.environ.get(variable):
                home = external_home(family)
                if home != (Path.home() / f".{family}").resolve():
                    args.extend([f"--{family}-home", str(home)])
        if self.context is not None:
            args.extend(["--context-session", self.context.session_id,
                         "--context-snapshot", self.context.snapshot_id])
        return args

    def session_args(self, parent_key: str | None) -> list[str]:
        """Include only bindings available to this session, including on reconnect."""
        from cleo.workflows.receipts import current_receipt

        args = self.args
        role = current_swarm_role.get()
        if path := current_receipt.get():
            args.extend(["--workflow-receipt", str(path)])
        elif parent_key and can_delegate(role):
            if role == "planner":
                args.append("--planner")
            args.extend(["--swarm-parent-key", parent_key])
        return args

    def codex_config(
        self, *, approval_mode: str = "deny_all", computer_client: str | None = None,
    ) -> CodexConfig:
        config, _ = self.codex_launch(approval_mode=approval_mode, computer_client=computer_client)
        return config

    def host_context(self, *, computer: bool) -> HostContext:
        """Use the same role and bindings as session_args, even for prewarmed clients."""
        from cleo.workflows.receipts import current_receipt

        return HostContext(
            role="workflow" if current_receipt.get() else current_swarm_role.get(),
            memory=True, computer=computer, handoff=self.context is not None,
        )

    def codex_launch(
        self, *, approval_mode: str, computer_client: str | None,
    ) -> tuple[CodexConfig, HostContext]:
        """Purpose: Match owned desktop tool grants to the session's native approval policy.

        Input: Bound settings, approval mode and the session's computer client key.
        Output: Process-local Codex MCP overrides and guidance. Native review requests must not
        be bypassed by the deny-all desktop grant.
        """
        from cleo.integrations.computer import COMPUTER_TOOLS, read_settings, server_configuration
        computer = tuple(
            f"mcp_servers.{name}.{key}={json.dumps(value)}"
            for name, config in server_configuration(
                self.computer_config_path, computer_client).items()
            for key, value in config.items()
        )
        if computer:
            # Waiting for a user takeover or an authorization prompt may take several minutes.
            computer += ("mcp_servers.cleo_computer.tool_timeout_sec=660",)
        computer_permissions = ()
        if computer:
            settings = read_settings(self.computer_config_path)
            if not settings.command:
                # Both built-in destinations use these two explicitly selected desktop tools.
                # Keep native review policies and unrelated/custom MCP permissions unchanged.
                computer_permissions = tuple(
                    f'mcp_servers.cleo_computer.tools.{name}.approval_mode='
                    + json.dumps("approve" if approval_mode == "deny_all" else "prompt")
                    for name in COMPUTER_TOOLS
                )
        from openai_codex import CodexConfig

        from cleo.workflows.receipts import ITEMS_TOOL, VERDICT_TOOL, current_receipt

        args = self.session_args(computer_client)
        overrides = [
            f"mcp_servers.cleo.command={json.dumps(sys.executable)}",
            f"mcp_servers.cleo.args={json.dumps(args)}",
            "mcp_servers.cleo.enabled=true",
            "mcp_servers.cleo.required=true",
        ]
        if current_receipt.get():
            overrides.extend(
                f'mcp_servers.cleo.tools.{name}.approval_mode="approve"'
                for name in (VERDICT_TOOL, ITEMS_TOOL)
            )
        config = CodexConfig(config_overrides=(*overrides, *computer, *computer_permissions))
        return config, self.host_context(computer=bool(computer))

    def stdio_servers(self, computer_client: str | None = None) -> dict:
        """Resolve commands and session bindings once for all stdio clients."""
        from cleo.integrations.computer import server_configuration

        return {
            "cleo": {"command": sys.executable, "args": self.session_args(computer_client)},
            **server_configuration(self.computer_config_path, computer_client),
        }

    def claude_servers(self, computer_client: str | None = None) -> dict:
        servers = self.stdio_servers(computer_client)
        servers["cleo"]["type"] = "stdio"
        return servers

    def acp_servers(self, computer_client: str | None = None) -> list[McpServerStdio]:
        """Compose the session's ACP stdio entries."""
        from acp.schema import McpServerStdio

        return [
            McpServerStdio(name=name, env=[], **config)
            for name, config in self.stdio_servers(computer_client).items()
        ]
