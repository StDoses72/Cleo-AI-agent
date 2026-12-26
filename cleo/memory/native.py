"""Read message text from native transcripts without indexing prompts or tool payloads."""

from __future__ import annotations

import json
from pathlib import Path


def _lines(stream, reverse, block_size=65536):
    """Yield exact byte offsets in either direction. Long lines span any number of blocks."""
    if not reverse:
        while line := stream.readline():
            yield stream.tell() - len(line), line
        return
    position = stream.seek(0, 2)
    fragments = []
    while position:
        size = min(block_size, position)
        position -= size
        stream.seek(position)
        block = stream.read(size)
        end = len(block)
        while (start := block.rfind(b"\n", 0, end)) != -1:
            fragments.append(block[start + 1:end])
            yield position + start + 1, b"".join(reversed(fragments))
            fragments.clear()
            end = start
        fragments.append(block[:end])
    if fragments:
        yield 0, b"".join(reversed(fragments))


def messages(path: Path, kind: str, *, reverse=False):
    """Yield byte offsets, roles and visible text. Skip partial writes and tool results."""
    for _, offset, role, content, _, _ in message_records(path, kind, reverse=reverse):
        yield offset, role, content


def message_records(path: Path, kind: str, *, reverse=False):
    """Include physical line (forward reads), native message ID and event time."""
    with path.open("rb") as stream:
        for number, (offset, line) in enumerate(_lines(stream, reverse), 1):
            # A valid record needs a message key (Claude) or a message type
            # (Codex). Escaped JSON strings still go through the parser.
            if b'"message"' not in line and b"\\u" not in line:
                continue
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
                identifier = (message.get("id") if kind == "codex" else
                              event.get("uuid") or message.get("id"))
                timestamp = event.get("timestamp")
                yield (None if reverse else number, offset, role, content,
                       identifier if isinstance(identifier, str) else None,
                       timestamp if isinstance(timestamp, str) else None)
