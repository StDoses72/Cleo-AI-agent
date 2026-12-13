"""Restart a read-only part of a completed workflow with one revised instruction."""

from typing import Any, Literal

from pydantic import BaseModel, ConfigDict, Field

from cleo.workflows.engine import new_run
from cleo.workflows.models import Definition, Schema
from cleo.workflows.validation import workflow_issues

RESULT_LIMIT = 6000


# Only the fields a new run can inherit. In particular, sessions, verdicts, partial
# receipts and round counters all belong to the original execution.
class _Output(BaseModel):
    text: str
    items: list[str] = Field(default_factory=list)


class _Progress(BaseModel):
    done: list[str]
    outputs: dict[str, _Output]


class _Approved(Schema):
    id: str
    node_id: str
    inputs: list[dict[str, str]]
    requested_at: int
    decision: Literal["approve"]
    decided_at: int
    note: str = ""


class _Completed(Schema):
    model_config = ConfigDict(extra="ignore")
    id: str
    status: Literal["completed"]
    workflow_id: str | None
    project_id: str
    definition: Definition
    task: str
    result: str
    progress: _Progress
    reviews: list[_Approved] = Field(default_factory=list)


def _plan(source: _Completed, node_id: str) -> dict[str, list[str]]:
    definition = source.definition
    nodes = {node.id: node for node in definition.nodes}
    # Check graph structure independently of which runtimes are installed today.
    if any(issue.code != "runtime_unknown" for issue in workflow_issues(definition, [])):
        raise ValueError("Invalid workflow graph.")
    if not isinstance(node_id, str) or node_id not in nodes or nodes[node_id].human:
        raise ValueError("Select an agent step to rerun.")
    if (set(source.progress.done) != nodes.keys() or source.progress.outputs.keys() != nodes.keys()
            or sorted(r.node_id for r in source.reviews)
            != sorted(node.id for node in definition.nodes if node.human)):
        raise ValueError("Incomplete workflow checkpoint.")

    # Follow *all* edges. Reaching a judge invalidates the entire loop, even if the
    # selected step was in the middle of the body or on just one parallel branch.
    rerun = {node_id}
    pending = [node_id]
    while pending:
        current = pending.pop()
        for edge in definition.edges:
            if edge.from_ == current and edge.to in nodes and edge.to not in rerun:
                rerun.add(edge.to)
                pending.append(edge.to)
    return {
        "reused": [key for key in nodes if key not in rerun],
        "rerun": [key for key in nodes if key in rerun],
        "writes": [key for key, node in nodes.items() if key in rerun and node.access == "write"],
    }


def plan_fork(original: dict[str, Any], node_id: str) -> dict[str, list[str]]:
    """Show the affected steps in graph order, including any that would prevent a fork."""
    return _plan(_Completed.model_validate(original), node_id)


def fork_run(original: dict[str, Any], node_id: str, instructions: str) -> dict[str, Any]:
    """Build a fresh run from saved outputs only. The caller binds its conversation and turn."""
    source = _Completed.model_validate(original)
    plan = _plan(source, node_id)
    if plan["writes"]:
        raise ValueError("Rerunning these steps could edit the workspace.")
    if not isinstance(instructions, str) or not instructions.strip():
        raise ValueError("Provide step instructions.")
    selected = next(node for node in source.definition.nodes if node.id == node_id)
    selected.instructions = instructions.strip()
    run = new_run(source.definition, source.task, workflow_id=source.workflow_id,
                  project_id=source.project_id)
    reused = plan["reused"]
    run["progress"]["done"] = sorted(reused)
    run["progress"]["outputs"] = {key: source.progress.outputs[key].model_dump() for key in reused}
    reviews = [item.model_dump(by_alias=True) for item in source.reviews if item.node_id in reused]
    if reviews:
        run["reviews"] = reviews
    run["fork"] = {
        "runId": source.id, "nodeId": node_id, "reused": reused,
        "originalResult": source.result[:RESULT_LIMIT],
        "truncated": len(source.result) > RESULT_LIMIT,
    }
    return run
