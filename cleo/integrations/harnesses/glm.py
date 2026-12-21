"""GLM Coding Plan sessions via the embedded OpenCode SDK and a private stdio channel."""

from __future__ import annotations

import asyncio
import json
import os
import shutil
from pathlib import Path

from cleo.harnesses.capabilities import PROVIDER_CAPABILITIES
from cleo.harnesses.control import HarnessModel
from cleo.integrations.harnesses.task_sdk import McpProvider, TaskSession, TurnInterrupted

PLANS = {"zhipuai-coding-plan", "zai-coding-plan"}


def sdk_entry() -> Path:
    """Resolve from an explicit SDK directory or the CLI installation, never task cwd."""
    locations = []
    if configured := os.environ.get("CLEO_OPENCODE_SDK"):
        directory = Path(configured).expanduser()
        if not directory.is_absolute():
            raise ValueError("CLEO_OPENCODE_SDK must be an absolute directory.")
        locations.append(directory)
    elif command := shutil.which("opencode"):
        binary = Path(command)
        locations.extend(
            [
                binary.resolve().parents[1].parent / "sdk",
                binary.parent / "node_modules/@opencode/sdk",
                binary.parent.parent / "lib/node_modules/@opencode/sdk",
            ]
        )
    for directory in locations:
        entry = directory / "dist/index.js"
        if entry.is_file():
            info = json.loads((directory / "package.json").read_text(encoding="utf-8"))
            if info.get("name") == "@opencode/sdk" and info.get("version") == "2.6.6":
                return entry.resolve()
    raise FileNotFoundError(
        "Install @opencode/sdk@2.6.6 alongside OpenCode or set CLEO_OPENCODE_SDK."
    )


class GlmProvider(McpProvider):
    provider_type = "opencode_sdk"
    capabilities = PROVIDER_CAPABILITIES[provider_type]
    command = "node"
    setup = "Configure a GLM model in zhipuai-coding-plan or zai-coding-plan in OpenCode."

    async def check_connection(self, project_path: str) -> None:
        self.executable()
        sdk_entry()

    def _model(self, model: str | None) -> str:
        chosen = super()._model(model)
        plan, _, identifier = chosen.partition("/")
        if plan not in PLANS or not identifier:
            raise ValueError(self.setup)
        return chosen

    async def list_models(self, project_path: str = ".") -> tuple[HarnessModel, ...]:
        await self.check_connection(project_path)
        result = await self._call(project_path, {"type": "models"})
        models = list(dict.fromkeys([*result["models"], *self.settings.models]))
        if self.settings.model and self.settings.model not in models:
            models.insert(0, self.settings.model)
        if not models:
            raise ValueError(self.setup)
        return tuple(
            HarnessModel(
                self._model(m),
                m,
                "GLM · OpenCode Coding Plan",
                m == self.settings.model or len(models) == 1,
                None,
                (),
                availability_source="config",
            )
            for m in models
        )

    async def _run(self, s: TaskSession, prompt: str) -> str:
        result = await self._call(
            s.cwd,
            {
                "type": "prompt", "session": s.native, "model": s.model, "text": prompt,
                "servers": self.servers(s),
            },
            s,
        )
        return result["text"]

    async def _call(self, cwd: str, request: dict, s: TaskSession | None = None) -> dict:
        from cleo.config.settings import APP_HOME

        worker = Path(__file__).with_name("opencode.mjs")
        database = APP_HOME / "data" / "opencode" / "glm.db"
        if s:
            database.parent.mkdir(parents=True, exist_ok=True)
        proc = await asyncio.create_subprocess_exec(
            self.executable(),
            str(worker),
            sdk_entry().as_uri(),
            cwd=cwd,
            stdin=asyncio.subprocess.PIPE,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.DEVNULL,
            limit=16 * 1024 * 1024,
        )

        async def send(value):
            proc.stdin.write((json.dumps(value) + "\n").encode())
            await proc.stdin.drain()

        try:
            await send(
                {**request, "db": str(database) if s else ":memory:", "plans": sorted(PLANS)}
            )
            while line := await proc.stdout.readline():
                msg = json.loads(line)
                kind = msg["type"]
                if kind == "session" and s:
                    s.identify(msg["id"])
                elif kind == "permission" and s:
                    allow = await s.permission(msg["action"], {"resources": msg["resources"]})
                    await send({"allow": allow})
                elif kind == "tool" and s:
                    await s.emit("tool_call", msg["name"], id=msg["id"])
                elif kind == "interrupted":
                    raise TurnInterrupted
                elif kind == "tool_result" and s:
                    await s.emit("tool_result", msg["status"], id=msg["id"])
                elif kind == "result":
                    return msg
                else:
                    raise RuntimeError(self.setup)
            raise RuntimeError(self.setup)
        finally:
            # EOF tells the worker to interrupt a live turn and close the SQLite host.
            proc.stdin.close()
            try:
                await asyncio.wait_for(proc.wait(), 4)
            except TimeoutError:
                proc.kill()
                await proc.wait()
