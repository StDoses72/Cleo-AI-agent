"""Python coding SDK adapters. Clients use their own native account configuration."""

from __future__ import annotations

import asyncio
import os
import shutil
from contextlib import asynccontextmanager

from cleo.harnesses.capabilities import PROVIDER_CAPABILITIES
from cleo.harnesses.control import HarnessModel
from cleo.integrations.harnesses.task_sdk import (
    McpProvider,
    TaskSession,
)


class CopilotProvider(McpProvider):
    provider_type = "copilot_sdk"
    capabilities = PROVIDER_CAPABILITIES[provider_type]
    command = "copilot"
    module = "copilot"
    setup = (
        "Check copilot login. SDK 1.0.35 expects Copilot CLI 1.0.112. "
        "Set COPILOT_CLI_PATH or use the Copilot ACP entry."
    )

    def executable(self) -> str:
        # Never download a runtime on a background model check.
        from copilot._cli_download import get_cached_cli_path

        explicit = os.environ.get("COPILOT_CLI_PATH")
        if explicit:
            if path := shutil.which(explicit):
                return path
            raise FileNotFoundError(self.setup)
        # A side-by-side installation keeps the normal ACP command untouched.
        from copilot._cli_version import CLI_VERSION

        return (
            get_cached_cli_path() or shutil.which(f"copilot-{CLI_VERSION}") or super().executable()
        )

    @asynccontextmanager
    async def _client(self):
        from copilot import CopilotClient, RuntimeConnection

        client = CopilotClient(connection=RuntimeConnection.for_stdio(path=self.executable()))
        try:
            await client.start()
            yield client
        finally:
            await client.stop()

    async def list_models(self, project_path: str = ".") -> tuple[HarnessModel, ...]:
        await self.check_connection(project_path)
        try:
            async with self._client() as client:
                if not (await client.get_auth_status()).isAuthenticated:
                    raise RuntimeError("Not authenticated")
                models = await client.list_models()
        except Exception:
            raise RuntimeError(self.setup) from None
        if not models:
            # A signed-in CLI can run its default model even without a catalog.
            # TaskSession.model maps "default" to None for the SDK.
            default = self.settings.model or "default"
            return tuple(
                HarnessModel(
                    identifier, "Copilot default" if identifier == "default" else identifier,
                    "GitHub Copilot", identifier == default, None, (),
                    availability_source="config",
                )
                for identifier in dict.fromkeys([default, *self.settings.models])
            )
        return tuple(
            HarnessModel(m.id, m.name, "GitHub Copilot", self.settings.model == m.id, None, ())
            for m in models
        )

    async def _run(self, s: TaskSession, prompt: str) -> str:
        from copilot import PermissionNoResult
        from copilot.generated.rpc import PermissionDecisionApproveOnce, PermissionDecisionReject

        async def decide(request, invocation):
            if invocation.get("managed_settings_enabled") or getattr(
                request, "managed_approval_required", False
            ):
                return PermissionNoResult()
            details = request.to_dict()
            command = details.get("fullCommandText") or details.get("kind", "Copilot")
            if not await s.permission(command, details):
                return PermissionDecisionReject()
            return PermissionDecisionApproveOnce(
                approved_interactively=s.options.approval_mode == "user"
            )

        options = dict(
            working_directory=s.cwd,
            model=s.model,
            on_permission_request=decide,
            mcp_servers={k: {**v, "tools": ["*"]} for k, v in self.servers(s).items()},
        )
        async with self._client() as client:
            session = (
                await client.resume_session(s.native, **options)
                if s.native
                else await client.create_session(**options)
            )
            try:
                s.identify(session.session_id)
                result = await session.send_and_wait(prompt, timeout=3600)
                if not result:
                    raise RuntimeError("Copilot ended without a message")
                return result.data.content
            except asyncio.CancelledError:
                await session.abort()
                raise
            finally:
                await session.disconnect()
