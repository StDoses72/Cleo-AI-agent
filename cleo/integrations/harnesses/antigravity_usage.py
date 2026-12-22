"""Read Antigravity plan windows through the signed-in client's usage command."""

import asyncio
import json
import shutil
from datetime import datetime

from cleo.integrations.claude_cli import process_options, stop_process
from cleo.runtime.usage import RateLimitWindowUsage


async def read_usage(command: str, env: dict[str, str]) -> tuple[RateLimitWindowUsage, ...]:
    path = shutil.which(command, path=env.get("PATH"))
    if not path:
        return ()
    process = await asyncio.create_subprocess_exec(
        path, "usage", "--json", env=env, stdin=asyncio.subprocess.DEVNULL,
        stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.DEVNULL, **process_options(),
    )
    try:
        output, _ = await asyncio.wait_for(process.communicate(), 10)
        return () if process.returncode else usage_windows(json.loads(output))
    finally:
        await stop_process(process)


def usage_windows(reply: dict) -> tuple[RateLimitWindowUsage, ...]:
    """Use the machine-readable remaining fractions. Separate model pools share no limit."""
    command = reply.get("command") if isinstance(reply, dict) else None
    if not isinstance(command, dict) or command.get("name") != "usage":
        return ()
    data = command.get("data")
    groups = data.get("groups") if isinstance(data, dict) else None
    windows = []
    for group in groups if isinstance(groups, list) else []:
        if not isinstance(group, dict) or not isinstance(group.get("buckets"), list):
            continue
        for bucket in group["buckets"]:
            if not isinstance(bucket, dict):
                continue
            minutes = {"5h": 300, "weekly": 10080}.get(str(bucket.get("window")))
            left = bucket.get("remaining_fraction")
            if not minutes or type(left) not in (float, int) or not 0 <= left <= 1:
                continue
            try:
                reset = int(datetime.fromisoformat(bucket.get("reset_time")).timestamp())
            except (TypeError, ValueError, OverflowError):
                reset = None
            label = group.get("name")
            windows.append(RateLimitWindowUsage(
                used_percent=round((1 - left) * 100), window_minutes=minutes,
                resets_at=reset, scope=label if isinstance(label, str) else None,
            ))
    return tuple(windows)
