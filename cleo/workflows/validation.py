"""Everything that keeps a workflow from running, found before any agent starts.

The same checks, in the same order, as `workflowIssues` in
`ui/src/components/workflows/workflow-model.ts`: the canvas reports them while the user draws,
and the backend decides with them whether a run may start.
"""

from collections.abc import Iterable

from cleo.workflows.models import (
    END,
    START,
    Definition,
    Edge,
    Harness,
    Issue,
)
from cleo.workflows.topology import levels


def _successors(definition: Definition) -> dict[str, list[str]]:
    following: dict[str, list[str]] = {}
    for edge in definition.edges:
        if edge.loop is None:
            following.setdefault(edge.from_, []).append(edge.to)
    return following


def _reachable(following: dict[str, list[str]], origin: str) -> set[str]:
    seen = {origin}
    queue = [origin]
    while queue:
        for target in following.get(queue.pop(), []):
            if target not in seen:
                seen.add(target)
                queue.append(target)
    return seen


def loop_body(definition: Definition, edge: Edge) -> list[str]:
    """Purpose: The stretch a loop repeats.

    Input: An edge back from a judge to an earlier node. Output: Every node on a path from that
    node to the judge, both included, in the definition's order; empty when the edge does not
    point backwards.
    """
    following = _successors(definition)
    after = _reachable(following, edge.to)
    if edge.from_ not in after:
        return []
    return [node.id for node in definition.nodes
            if node.id in after and edge.from_ in _reachable(following, node.id)]


def workflow_issues(definition: Definition, harnesses: Iterable[Harness],
                    inherited: str | None = None) -> list[Issue]:
    """Input: A definition and the harnesses that exist now. Output: Issues in reading order;
    an empty list means the workflow can run."""
    issues: list[Issue] = []
    if not definition.name.strip():
        issues.append(Issue(code="name_missing"))
    if not definition.nodes:
        issues.append(Issue(code="no_nodes"))
        return issues
    forward = [edge for edge in definition.edges if edge.loop is None]
    ids = {node.id for node in definition.nodes}
    origins, targets = ids | {START}, ids | {END}
    if (len(ids) != len(definition.nodes) or {START, END} & ids
            or len({edge.id for edge in definition.edges}) != len(definition.edges)
            or any(edge.from_ not in origins or edge.to not in targets
                   or (edge.loop and (edge.from_ not in ids or edge.to not in ids))
                   for edge in definition.edges)):
        return [Issue(code="invalid_graph")]
    if not any(edge.from_ == START for edge in forward):
        issues.append(Issue(code="start_unconnected"))
    if not any(edge.to == END for edge in forward):
        issues.append(Issue(code="end_unconnected"))
    if levels(definition)[1]:
        issues.append(Issue(code="cycle"))
    known = {harness.id: harness for harness in harnesses}
    roles = {node.id: node.role.strip() for node in definition.nodes}
    lists = {node.id for node in definition.nodes if node.each is not None}
    humans = {node.id for node in definition.nodes if node.human}
    for node in definition.nodes:
        subject = roles[node.id]
        # A node without a name is reported once; its other gaps show when it can be named.
        if not subject:
            issues.append(Issue(code="role_missing", node_id=node.id))
            continue

        def report(code: str, node_id: str = node.id, subject: str = subject) -> None:
            issues.append(Issue(code=code, node_id=node_id, subject=subject))

        if not node.instructions.strip():
            report("instructions_missing")
        lists_items = any(edge.from_ == node.id and edge.to in lists for edge in forward)
        if node.human:
            if (node.harness is not None or node.model is not None or node.effort is not None
                    or node.speed is not None or node.access != "read" or node.workspace != "shared"
                    or node.delegation != "default" or node.permission != "review"
                    or node.each is not None or node.fresh or lists_items):
                report("human_settings")
        else:
            harness = known.get(node.harness or inherited)
            if node.harness is not None:
                if harness is None or node.model not in harness.models:
                    report("runtime_unknown")
                elif not harness.available:
                    report("runtime_unavailable")
            elif inherited is not None and harness is None:
                report("runtime_unknown")
            if harness and node.access == "read" and not harness.read_only:
                report("read_only_unavailable")
            # Verdict and list receipts both require the harness to accept Cleo's tools.
            judges = any(edge.from_ == node.id and edge.loop for edge in definition.edges)
            if (judges or lists_items) and harness is not None and not harness.tools:
                report("tools_missing")
        sources = [edge for edge in forward if edge.to == node.id]
        if not sources:
            report("node_no_input")
        if not any(edge.from_ == node.id for edge in forward):
            report("node_no_output")
        if not node.human and node.each is not None:
            # The list comes from one node; the task is not a list, and a join has no single list.
            if len(sources) != 1 or sources[0].from_ == START:
                report("each_predecessor")
            if node.each < 2:
                report("each_range")
    bodies: list[set[str]] = []
    for edge in definition.edges:
        if edge.loop is None:
            continue
        subject = f"{roles.get(edge.to, '')} ⇄ {roles.get(edge.from_, '')}"

        def flag(code: str, edge_id: str = edge.id, subject: str = subject) -> None:
            issues.append(Issue(code=code, edge_id=edge_id, subject=subject))

        if edge.loop.max_rounds < 1:
            flag("loop_rounds")
        inside = set(loop_body(definition, edge))
        if not inside:
            flag("loop_target")
            continue
        if inside & humans:
            flag("human_loop")
        # What repeats must be closed: work leaves it only through the judge and enters only
        # at its first node.
        if any((link.from_ in inside and link.from_ != edge.from_ and link.to not in inside)
               or (link.to in inside and link.to != edge.to and link.from_ not in inside)
               for link in forward):
            flag("loop_leak")
        if any(inside & other for other in bodies):
            flag("loop_overlap")
        bodies.append(inside)
    return issues
