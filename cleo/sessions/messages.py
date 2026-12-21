"""Conversion between stored chat histories and session events, and session titles."""

from __future__ import annotations

from collections.abc import Set
from typing import Any

from pydantic import BaseModel, ConfigDict

from cleo.sessions.rewind import active_events


class StoredMessage(BaseModel):
    """A legacy chat record. Preserve provider fields, tool calls and usage on round trips."""

    model_config = ConfigDict(extra="allow")
    type: str
    content: Any
    id: str | None = None


def message_to_dict(message: StoredMessage) -> dict[str, Any]:
    return {"type": message.type, "data": message.model_dump(exclude_unset=True)}


def messages_from_dict(messages: list[dict[str, Any]]) -> list[StoredMessage]:
    return [
        StoredMessage.model_validate({**_message_data(item), "type": _message_type(item)})
        for item in messages
    ]


def title_text(content: Any) -> str:
    """Purpose: Plain text of a message ``content`` (string or content blocks)."""
    if isinstance(content, str):
        return " ".join(content.split())
    if isinstance(content, list):
        parts: list[str] = []
        for block in content:
            if isinstance(block, str):
                parts.append(block)
            elif isinstance(block, dict):
                text = block.get("text") or block.get("content")
                if isinstance(text, str):
                    parts.append(text)
        return " ".join(" ".join(parts).split())
    return ""


def automatic_title(content: Any, limit: int = 60) -> str | None:
    """Purpose: Title a session from its first user message, truncated with ``...``."""
    title = title_text(content)
    if not title:
        return None
    if len(title) <= limit:
        return title
    return title[: limit - 3].rstrip() + "..."


def title_from_events(events: list[dict[str, Any]]) -> str | None:
    """Purpose: Title from the first user event, preferring what the user saw."""
    for event in events:
        if event.get("type") == "user_message" or event.get("actor") == "user":
            # Generated instructions are internal; title from what the user sees.
            data = event.get("data")
            display = data.get("display_prompt") if isinstance(data, dict) else None
            title = automatic_title(display or event.get("content"))
            if title:
                return title
    return None


def _message_type(serialized: dict[str, Any]) -> str:
    data = serialized.get("data") if isinstance(serialized.get("data"), dict) else serialized
    return str(serialized.get("type") or data.get("type") or "unknown")


def _message_data(serialized: dict[str, Any]) -> dict[str, Any]:
    data = serialized.get("data")
    return data if isinstance(data, dict) else serialized


_EVENT_TYPES = {
    "human": "user_message",
    "ai": "assistant_message",
    "system": "system_message",
    "tool": "tool_result",
}
_ACTORS = {"human": "user", "ai": "assistant", "system": "system", "tool": "tool"}


def message_events(
    messages: list[StoredMessage], existing_source_ids: Set[str],
) -> list[dict[str, Any]]:
    """Purpose: Events for the messages not yet recorded, keyed by ``source_message_id``.

    Input: A chat history and the source ids already in the log. Output: Event
    requests for ``SessionStore.append_events``; unknown message types become
    ``provider_event``.
    """
    new_events: list[dict[str, Any]] = []
    for index, message in enumerate(messages):
        source_message_id = str(message.id or f"{message.type}-{index}")
        if source_message_id in existing_source_ids:
            continue
        serialized = message_to_dict(message)
        data = _message_data(serialized)
        message_type = _message_type(serialized)
        source_message_id = str(data.get("id") or f"{message_type}-{index}")
        data["id"] = source_message_id
        if source_message_id in existing_source_ids:
            continue
        new_events.append(
            {
                "type": _EVENT_TYPES.get(message_type, "provider_event"),
                "actor": _ACTORS.get(message_type, "provider"),
                "content": data.get("content"),
                "message": serialized,
                "source_message_id": source_message_id,
                "created_at": data.get("created_at"),
            }
        )
    return new_events


def history_from_events(events: list[dict[str, Any]]) -> list[StoredMessage]:
    """Purpose: Rebuild the stored chat history, skipping rewound turns."""
    serialized = [
        event["message"]
        for event in active_events(events)
        if isinstance(event.get("message"), dict)
    ]
    return messages_from_dict(serialized)
