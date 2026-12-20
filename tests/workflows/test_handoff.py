from dataclasses import replace

from cleo.workflows.engine import NodeTask
from cleo.workflows.handoff import ACCESS, NODE_CONTEXT, node_prompt
from cleo.workflows.models import Node

NODE = Node(id="fix", role="Fixer", instructions="Fix what fails.")
TASK = NodeTask(NODE, "stop the bounce", {}, inputs=(("Criteria", "within 1%"), ("Judge", "no")),
                round=2, rounds=3, sent_back=True, previous="patched the seek",
                news=(("Judge", "no"),))


def test_a_new_session_is_told_everything() -> None:
    assert node_prompt(TASK) == "\n\n".join([
        f"{NODE_CONTEXT} {ACCESS['read']}",
        "Fix what fails.", "Task:\nstop the bounce",
        "This is round 2 of 3. Address what the review below asks for.",
        "What you handed back last round:\npatched the seek",
        "From Criteria:\nwithin 1%", "From Judge:\nno"])
    first = replace(TASK, round=1, sent_back=False, previous=None, inputs=TASK.inputs[:1])
    assert "This is round 1 of 3.\n\nFrom Criteria" in node_prompt(first)
    assert "round" not in node_prompt(replace(first, round=None, rounds=None))


def test_a_session_that_goes_on_is_told_only_what_is_new() -> None:
    assert node_prompt(TASK, continued=True) == (
        "This is round 2 of 3. Address what the review below asks for.\n\nFrom Judge:\nno")
    judge = replace(TASK, judge=True, sent_back=False, news=(("Fixer", "done"),))
    assert node_prompt(judge, continued=True) == "\n\n".join([
        "This is round 2 of 3.", "From Fixer:\ndone",
        "Call cleo.workflow_submit_verdict with your pass or revise decision and feedback."])


def test_a_judge_is_told_when_the_round_is_the_last() -> None:
    last = replace(TASK, judge=True, sent_back=False, round=3)
    for text in (node_prompt(last), node_prompt(last, continued=True)):
        assert "This is round 3 of 3. It is the last round." in text
        assert "recommend what to accept as it is and what to give up" in text
    assert "It is the last round" not in node_prompt(replace(last, judge=False))


def test_a_new_session_is_told_it_is_an_unattended_node_and_what_it_may_change() -> None:
    reading = node_prompt(TASK)
    assert "do not call ExitPlanMode" in reading and "may only read" in reading
    writing = node_prompt(replace(TASK, node=NODE.model_copy(update={"access": "write"})))
    assert "Change only the files your task involves." in writing
    assert NODE_CONTEXT not in node_prompt(TASK, continued=True)
