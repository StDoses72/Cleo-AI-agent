import copy
from concurrent.futures import ThreadPoolExecutor

import pytest

from cleo.workflows.engine import decide_review
from cleo.workflows.fork import fork_run
from cleo.workflows.lessons import forget_lesson, list_lessons, matching_lessons, save_lesson
from tests.workflows.test_engine import Script, carry, run_of
from tests.workflows.test_workflows import agent, graph


def _run():
    definition = graph([agent("plan"), agent("review", human=True), agent("report")],
                       ["start>plan", "plan>review", "review>report", "report>end"])
    run = run_of(definition, "private task")
    run["threadId"] = "origin"
    script = Script(plan="private output")
    carry(run, script)
    decide_review(run, run["reviews"][0]["id"], "approve")
    carry(run, script)
    return run


def test_lessons_preserve_provenance_but_never_copy_outputs(tmp_path):
    assert list_lessons(tmp_path) == []
    original = _run()
    first = save_lesson(tmp_path, original, "plan", "  拆成三步。\n")
    assert first == {
        "project": "p", "workflowId": "wf", "workflowName": "w", "nodeId": "plan",
        "role": "plan", "text": "拆成三步。", "runId": original["id"], "threadId": "origin",
        "createdAt": first["createdAt"], "id": first["id"]}
    assert save_lesson(tmp_path, original, "plan", "拆成三步。") == first
    second = save_lesson(tmp_path, original, "report", "Cite the sources.")
    assert list_lessons(tmp_path) == [second, first]
    path = tmp_path / "workflows/lessons/entries.json"
    assert "private" not in path.read_text("utf-8")
    following = _run()
    following["status"] = "running"
    snapshot = matching_lessons(tmp_path, following)
    forget_lesson(tmp_path, first["id"])
    assert snapshot == [second, first]
    assert matching_lessons(tmp_path, following) == [second]


def test_matching_is_bound_to_project_workflow_node_and_role(tmp_path):
    original = _run()
    entry = save_lesson(tmp_path, original, "plan", "Use a short list.")
    for change in ({"projectId": "another"}, {"workflowId": None}, {"workflowId": "copy"}):
        assert not matching_lessons(tmp_path, {**original, **change})
    copied = copy.deepcopy(original)
    copied["workflowId"] = copied["definition"]["id"] = "copy"
    assert not matching_lessons(tmp_path, copied)
    for change in ({"id": "another"}, {"role": "different"}, {"human": True}):
        changed = copy.deepcopy(original)
        changed["definition"]["nodes"][0].update(change)
        assert not matching_lessons(tmp_path, changed)
    original["definition"]["name"] = "renamed"
    assert matching_lessons(tmp_path, original) == [entry]


def test_only_user_text_for_completed_agent_steps_can_be_saved(tmp_path):
    original = _run()
    for node in ("review", "unknown"):
        with pytest.raises(ValueError):
            save_lesson(tmp_path, original, node, "remember")
    for text in (" ", None, "x" * 2001):
        with pytest.raises(ValueError):
            save_lesson(tmp_path, original, "plan", text)
    for patch in ({"workflowId": None}, {"status": "waiting"}, {"sessions": []}):
        with pytest.raises(ValueError):
            save_lesson(tmp_path, {**original, **patch}, "plan", "remember")
    fork = fork_run(original, "report", "revise")
    fork["threadId"] = "next"
    carry(fork, Script())
    with pytest.raises(ValueError):
        save_lesson(tmp_path, fork, "plan", "step wasn't run here")
    assert not list_lessons(tmp_path)


def test_concurrent_saves_and_malformed_data(tmp_path):
    original = _run()
    with ThreadPoolExecutor(max_workers=4) as pool:
        entries = list(pool.map(
            lambda index: save_lesson(tmp_path, original, "plan", str(index)), range(12)))
    assert {item["id"] for item in list_lessons(tmp_path)} == {item["id"] for item in entries}
    path = tmp_path / "workflows/lessons/entries.json"
    path.write_text("invalid", encoding="utf-8")
    with pytest.raises(ValueError):
        save_lesson(tmp_path, original, "plan", "hello")
    assert matching_lessons(tmp_path, original) == []
    assert path.read_text("utf-8") == "invalid"
