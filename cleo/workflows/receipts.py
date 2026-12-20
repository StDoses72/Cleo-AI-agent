"""Typed, attempt-local workflow submissions shared with the harness's stdio MCP process."""

from __future__ import annotations

import json
import sqlite3
from collections.abc import Iterator
from contextlib import ExitStack, closing, contextmanager
from contextvars import ContextVar
from pathlib import Path
from tempfile import TemporaryDirectory
from typing import Annotated, Literal

from pydantic import Field, StringConstraints

from cleo.mcp.legacy_names import tool_name
from cleo.workflows.engine import Handoff, NodeFailed, NodeTask

Text = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=4000)]
Items = Annotated[list[Text], Field(min_length=1)]
current_receipt: ContextVar[Path | None] = ContextVar("workflow_receipt", default=None)
# An empty tuple is a read-only step that just replies. None means an editing step
# or a session outside the workflow.
read_only_submissions: ContextVar[tuple[str, ...] | None] = ContextVar(
    "read_only_submissions", default=None)
VERDICT_TOOL = "workflow_submit_verdict"
ITEMS_TOOL = "workflow_submit_items"


@contextmanager
def submission_scope(task: NodeTask) -> Iterator[Path | None]:
    """Only this attempt's launched transports receive the private database path."""
    kinds = tuple(name for name, needed in ((VERDICT_TOOL, task.judge), (ITEMS_TOOL, task.lists))
                  if needed)
    with ExitStack() as scope:
        path = None
        if kinds:
            directory = scope.enter_context(TemporaryDirectory(prefix="cleo-handoff-"))
            path = Path(directory).resolve() / "receipt.sqlite3"
            with closing(sqlite3.connect(path)) as db, db:
                db.execute("CREATE TABLE receipts (kind TEXT PRIMARY KEY, body TEXT)")
                db.executemany("INSERT INTO receipts (kind) VALUES (?)", [(k,) for k in kinds])
        scope.callback(current_receipt.reset, current_receipt.set(path))
        required = kinds if task.node.access == "read" else None
        scope.callback(read_only_submissions.reset, read_only_submissions.set(required))
        yield path


def _connect(path: Path):
    # A late call cannot recreate a finished attempt's database.
    return sqlite3.connect(path.as_uri() + "?mode=rw", uri=True)


def _submit(path: Path, kind: str, value: object) -> str:
    body = json.dumps(value, ensure_ascii=False)
    with closing(_connect(path)) as db, db:
        updated = db.execute("UPDATE receipts SET body=? WHERE kind=? AND (body IS NULL OR body=?)",
                             (body, kind, body))
        if updated.rowcount != 1:
            raise ValueError("This submission conflicts with the recorded handoff.")
    return "Recorded."


def _receipt_kind(kind: str) -> str:
    """Recognize pre-split receipt keys without rewriting an active attempt's database."""
    # The interim server stored its unqualified, generic submission names.
    if kind in {"submit_verdict", "submit_items"}:
        kind = f"cleo_workflow.{kind}"
    return tool_name(kind).removeprefix("cleo.").removeprefix("mcp__cleo__")


def register_tools(server, path: Path) -> list[str]:
    """Expose exactly the kinds of handoff expected of this attempt."""
    with closing(_connect(path)) as db:
        kinds = {_receipt_kind(k): k for k, in db.execute("SELECT kind FROM receipts")}

    instructions = []
    if VERDICT_TOOL in kinds:
        instructions.append(f"Record this step's review with {VERDICT_TOOL}.")

        @server.tool(name=VERDICT_TOOL)
        def verdict(verdict: Literal["pass", "revise"], feedback: Text) -> str:
            """Submit your review decision and the evidence or changes it calls for."""
            return _submit(path, kinds[VERDICT_TOOL], {"verdict": verdict, "feedback": feedback})

    if ITEMS_TOOL in kinds:
        instructions.append(f"Record this step's ordered work items with {ITEMS_TOOL}.")

        @server.tool(name=ITEMS_TOOL)
        def items(items: Items) -> str:
            """Submit the ordered, self-contained work items for the next node."""
            return _submit(path, kinds[ITEMS_TOOL], items)

    return instructions


def collect(path: Path | None, reply: str) -> Handoff:
    if path is None:
        return Handoff(text=reply.strip())
    with closing(_connect(path)) as db:
        rows = db.execute("SELECT kind, body FROM receipts").fetchall()
    submissions = {}
    for kind, body in rows:
        if body is None:
            raise NodeFailed(f"Missing required workflow submission: {kind}.")
        submissions[_receipt_kind(kind)] = json.loads(body)
    review = submissions.get(VERDICT_TOOL, {})
    feedback = review.get("feedback", "")
    text = reply.strip()
    if feedback and feedback != text:
        text = "\n\n".join(part for part in (text, feedback) if part)
    return Handoff(text=text, verdict=review.get("verdict"),
                   items=tuple(submissions.get(ITEMS_TOOL, ())))
