"""Read message text from native transcripts without indexing prompts or tool payloads."""

from __future__ import annotations

import json
from pathlib import Path


def messages(path: Path, kind: str):
    """Yield byte offsets, roles and visible text. Skip partial writes and tool results."""
    with path.open("rb") as stream:
        while True:
            offset = stream.tell()
            line = stream.readline()
            if not line:
                break
            try:
                event = json.loads(line)
            except (ValueError, RecursionError):
                continue
            if not isinstance(event, dict):
                continue
            if kind == "codex":
                # event_msg mirrors response_item. Only use the canonical message.
                message = event.get("payload")
                if (event.get("type") != "response_item" or not isinstance(message, dict)
                        or message.get("type") != "message"):
                    continue
            else:
                message = event.get("message")
                if event.get("isMeta") or not isinstance(message, dict):
                    continue
            role = message.get("role", event.get("type"))
            if role not in ("user", "assistant"):
                continue
            content = message.get("content")
            if isinstance(content, list):
                content = "\n".join(
                    part["text"] for part in content if isinstance(part, dict)
                    and part.get("type") in ("text", "input_text", "output_text")
                    and isinstance(part.get("text"), str)
                )
            if isinstance(content, str) and content:
                yield offset, role, content
