import copy

import pytest

from cleo.workflows.engine import Handoff, decide_review
from cleo.workflows.fork import fork_run, plan_fork
from tests.workflows.test_engine import Script, carry, run_of
from tests.workflows.test_workflows import agent, graph


def test_fork_reuses_upstream_and_independent_outputs_without_copying_sessions():
    definition = graph(
        [agent("edit", access="write"), agent("check", harness="codex", model="fast"),
         agent("other"), agent("join")],
        ["start>edit", "edit>check", "start>other", "other>join", "check>join", "join>end"])
    original, _ = carry(run_of(definition), Script(join="光" * 6001))
    before = copy.deepcopy(original)
    assert plan_fork(original, "check") == {
        "reused": ["edit", "other"], "rerun": ["check", "join"], "writes": []}
    fork = fork_run(original, "check", "Check again")
    assert fork["fork"] == {"runId": original["id"], "nodeId": "check", "reused": ["edit", "other"],
                            "originalResult": "光" * 6000, "truncated": True}
    assert fork["id"] != original["id"] and fork["sessions"] == [] and "result" not in fork
    assert fork["task"] == original["task"] and fork["projectId"] == original["projectId"]
    expected = copy.deepcopy(original["definition"])
    expected["nodes"][1]["instructions"] = "Check again"
    assert fork["definition"] == expected
    script = Script(check="extra checks")
    carry(fork, script)
    assert fork["status"] == "completed"
    assert [(task.node.id, task.inputs) for task in script.tasks] == [
        ("check", (("edit", "edit done"),)),
        ("join", (("other", "other done"), ("check", "extra checks")))]
    assert original == before


def test_fork_inside_a_loop_restarts_the_whole_body_without_prior_rounds_or_verdicts():
    definition = graph([agent("startLoop"), agent("check"), agent("judge"), agent("last")],
                       ["start>startLoop", "startLoop>check", "check>judge", "judge>startLoop*2",
                        "judge>last", "last>end"])
    original, _ = carry(run_of(definition), Script(judge=[Handoff("no", verdict="revise"),
                                                         Handoff("yes", verdict="pass")]))
    fork = fork_run(original, "check", "check again")
    assert fork["progress"] == {"done": [], "outputs": {}} and not fork["rounds"]
    script = Script(judge=Handoff("yes", verdict="pass"))
    carry(fork, script)
    assert script.seen[0] == ("startLoop", 1, None, ())
    assert all(not task.previous and not task.resume for task in script.tasks)
    assert fork["rounds"] == {"e3": 1}


def test_fork_rejects_every_affected_write_even_across_a_loop():
    definition = graph(
        [agent("edit", access="write"), agent("test"), agent("ship", access="write")],
        ["start>edit", "edit>test", "test>edit*2", "test>ship", "ship>end"])
    original, _ = carry(run_of(definition), Script(test=Handoff("ok", verdict="pass")))
    assert plan_fork(original, "test")["writes"] == ["edit", "ship"]
    for step in ("edit", "test", "ship"):
        with pytest.raises(ValueError):
            fork_run(original, step, "check")


def test_reused_list_and_approval_survive_but_the_changed_output_needs_fresh_approval():
    definition = graph(
        [agent("first", human=True), agent("list"), agent("check", each=2),
         agent("last", human=True)],
        ["start>first", "first>list", "list>check", "check>last", "last>end"])
    script = Script(list=Handoff("list", items=("red", "blue")))
    original, _ = carry(run_of(definition), script)
    for _ in range(2):
        decide_review(original, original["reviews"][-1]["id"], "approve", "reviewed")
        carry(original, script)
    fork = fork_run(original, "check", "measure")
    assert fork["reviews"] == original["reviews"][:1]
    new = Script(check="new")
    carry(fork, new)
    assert [task.item for task in new.tasks] == ["red", "blue"]
    assert fork["status"] == "waiting"
    assert fork["reviews"][-1]["id"] != original["reviews"][-1]["id"]
    assert "new" in fork["reviews"][-1]["inputs"][0]["text"]
    with pytest.raises(ValueError):
        fork_run(original, "first", "skip")
    with pytest.raises(ValueError):
        decide_review(fork, original["reviews"][-1]["id"], "approve")


def test_fork_requires_complete_checkpoint_and_valid_selection_and_instructions():
    definition = graph([agent("a"), agent("b")], ["start>a", "a>b", "b>end"])
    original, _ = carry(run_of(definition), Script())
    for instructions in ("", "   ", None, []):
        with pytest.raises(ValueError):
            fork_run(original, "b", instructions)
    for key in ("missing", "start", "end", None):
        with pytest.raises(ValueError):
            plan_fork(original, key)
    for bad in ({"status": "failed"}, {"progress": {}}, {"definition": {}},
                {"progress": {"done": ["a", "b"], "outputs": {"a": {"text": "ok"}}}}):
        with pytest.raises(ValueError):
            fork_run({**original, **bad}, "b", "try again")
