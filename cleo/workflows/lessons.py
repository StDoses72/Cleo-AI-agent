"""User-written notes for one workflow role, separate from general project memory."""

import json
import secrets
from pathlib import Path
from typing import Annotated

from pydantic import Field, StringConstraints, TypeAdapter

from cleo.memory.repository import atomic_text, file_lock
from cleo.workflows.engine import now_ms
from cleo.workflows.models import Definition, Identifier, Schema


class _Lesson(Schema):
    id: str = Identifier
    project: str = Field(min_length=1)
    workflow_id: str = Identifier
    workflow_name: str = Field(max_length=60)
    node_id: str = Identifier
    role: str = Field(min_length=1, max_length=24)
    text: Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=2000)]
    thread_id: str = Field(min_length=1)
    run_id: str = Identifier
    created_at: int


_ENTRIES = TypeAdapter(list[_Lesson])


def _path(data_dir: Path) -> Path:
    return data_dir / "workflows" / "lessons" / "entries.json"


def list_lessons(data_dir: Path) -> list[dict]:
    """Return complete entries, newest first. A damaged file is never silently overwritten."""
    try:
        entries = _ENTRIES.validate_json(_path(data_dir).read_bytes())
    except FileNotFoundError:
        return []
    return [entry.model_dump(by_alias=True) for entry in entries]


def save_lesson(data_dir: Path, run: dict, node_id: str, text: str) -> dict:
    """Keep the user's own text and its origin, without copying a task or agent output."""
    definition = Definition.model_validate(run.get("definition"))
    node = next((item for item in definition.nodes if item.id == node_id), None)
    if (run.get("status") != "completed" or run.get("workflowId") != definition.id
            or not node or node.human or node_id not in run.get("progress", {}).get("done", [])
            or not any(session.get("nodeId") == node_id and session.get("status") == "done"
                       for session in run.get("sessions", []))):
        raise ValueError("A lesson needs a completed agent step in a saved workflow.")
    entry = _Lesson(
        id=secrets.token_hex(8), project=run.get("projectId"), workflow_id=definition.id,
        workflow_name=definition.name, node_id=node_id, role=node.role, text=text,
        thread_id=run.get("threadId"), run_id=run.get("id"), created_at=now_ms(),
    ).model_dump(by_alias=True)
    path = _path(data_dir)
    with file_lock(path.with_suffix(".lock")):
        existing = list_lessons(data_dir)
        for item in existing:
            if all(item[key] == entry[key] for key in (
                "project", "workflowId", "nodeId", "role", "text",
            )):
                return item
        atomic_text(path, json.dumps([entry, *existing], ensure_ascii=False, indent=2) + "\n")
    return entry


def forget_lesson(data_dir: Path, lesson_id: str) -> None:
    """Remove just the selected lesson. Past run snapshots retain their original inputs."""
    path = _path(data_dir)
    with file_lock(path.with_suffix(".lock")):
        existing = list_lessons(data_dir)
        remaining = [item for item in existing if item["id"] != lesson_id]
        if len(remaining) != len(existing):
            atomic_text(path, json.dumps(remaining, ensure_ascii=False, indent=2) + "\n")


def matching_lessons(data_dir: Path, run: dict) -> list[dict]:
    """Snapshot only notes belonging to a role still present in this project and workflow."""
    definition = Definition.model_validate(run.get("definition"))
    if run.get("workflowId") != definition.id:
        return []
    agents = {(node.id, node.role) for node in definition.nodes if not node.human}
    try:
        entries = list_lessons(data_dir)
    except (OSError, ValueError):
        # Optional lessons must not prevent a workflow from starting.
        return []
    return [item for item in entries if item["project"] == run.get("projectId")
            and item["workflowId"] == definition.id and (item["nodeId"], item["role"]) in agents]
