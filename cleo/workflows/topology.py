"""Forward depths for both layout and cycle detection, including unfinished drafts."""

from collections import deque

from cleo.workflows.models import START, Definition


def levels(definition: Definition) -> tuple[dict[str, int], bool]:
    """Longest path from the task in O(nodes + edges), without a call-stack depth limit."""
    degree = {START: 0, **{node.id: 0 for node in definition.nodes}}
    following: dict[str, list[str]] = {}
    for edge in definition.edges:
        if edge.loop is None:
            following.setdefault(edge.from_, []).append(edge.to)
            degree[edge.to] = degree.get(edge.to, 0) + 1
    depth = {key: 0 if key == START else 1 for key in degree}
    queue = deque(key for key, value in degree.items() if value == 0)
    while queue:
        source = queue.popleft()
        for target in following.get(source, []):
            depth[target] = max(depth[target], depth[source] + 1)
            degree[target] -= 1
            if degree[target] == 0:
                queue.append(target)
    return depth, any(degree.values())
