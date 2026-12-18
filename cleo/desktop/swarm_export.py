"""A completed swarm can be opened as a workflow draft before saving or running it."""

from __future__ import annotations

import secrets
from pathlib import Path

from cleo.i18n import tr
from cleo.routing.swarm import completed_tasks
from cleo.workflows.authoring import lay_out
from cleo.workflows.models import END, START, Definition


def swarm_draft(state_path: Path, parent_session_id: str, swarm_id: str) -> dict:
    """Convert the exact prompts and topology without carrying over permissions or outputs."""
    try:
        tasks = completed_tasks(state_path, parent_session_id, swarm_id)
    except ValueError as error:
        raise ValueError(tr("swarms.draft_unavailable")) from error
    prefix = secrets.token_hex(8)
    ids = {task.id: f"{prefix}-{i}" for i, task in enumerate(tasks)}
    # Even task names like "start" and "end" get their own node ids.
    consumed = {source for task in tasks for source in task.after}
    links = []
    for task in tasks:
        key = ids[task.id]
        if task.after:
            links.extend((ids[source], key) for source in task.after)
        else:
            links.append((START, key))
        if task.id not in consumed:
            links.append((key, END))
    draft = Definition.model_validate({
        "id": prefix, "name": tr("swarms.draft_name"), "origin": "drafted",
        "nodes": [
            {"id": ids[task.id], "role": (task.part or task.id)[:24],
             "instructions": task.prompt, "access": "read", "drafted": True}
            for task in tasks
        ],
        "edges": [{"id": f"{prefix}-e{i}", "from": a, "to": b}
                  for i, (a, b) in enumerate(links)],
        "start": {"x": 0, "y": 0}, "end": {"x": 0, "y": 0},
    })
    return lay_out(draft).model_dump(by_alias=True)
