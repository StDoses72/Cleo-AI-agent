import asyncio
import copy
import json

import pytest

from cleo.workflows.engine import Handoff, NodeFailed, decide_review, execute, leave, new_run
from tests.workflows.test_workflows import agent, graph


class Script:
    """A runner that answers from a table and remembers what each session was handed."""

    def __init__(self, **replies) -> None:
        self.replies = replies
        self.seen: list[tuple[str, int | None, str | None, tuple]] = []
        self.tasks: list = []
        self.active = 0
        self.most = 0

    def of(self, node_id: str) -> list:
        return [task for task in self.tasks if task.node.id == node_id]

    async def __call__(self, task) -> Handoff:
        self.seen.append((task.node.id, task.round, task.item, task.inputs))
        self.tasks.append(task)
        # As the desktop's runner does: the session the node goes on in, or a new one.
        task.session["threadId"] = task.resume or f"thread-{len(self.tasks)}"
        self.active += 1
        self.most = max(self.most, self.active)
        try:
            await asyncio.sleep(0)
            reply = self.replies.get(task.node.id, f"{task.node.id} done")
            if isinstance(reply, list):
                reply = reply.pop(0) if len(reply) > 1 else reply[0]
            if isinstance(reply, Exception):
                raise reply
            if callable(reply):
                reply = reply(task)
            return reply if isinstance(reply, Handoff) else Handoff(text=reply)
        finally:
            self.active -= 1


def run_of(definition, task: str = "the task") -> dict:
    return new_run(definition, task, workflow_id=definition.id, project_id="p")


def carry(run: dict, script: Script) -> tuple[dict, list[str]]:
    statuses: list[str] = []

    async def changed(current: dict) -> None:
        statuses.append(current["status"])

    asyncio.run(execute(run, script, changed))
    return run, statuses


def test_a_chain_hands_each_reply_to_the_next_node() -> None:
    script = Script()
    definition = graph([agent("a"), agent("b")], ["start>a", "a>b", "b>end"])
    run, statuses = carry(run_of(definition), script)
    assert (run["status"], run["result"]) == ("completed", "b done")
    assert [(seen[0], seen[3]) for seen in script.seen] == [("a", ()), ("b", (("a", "a done"),))]
    assert [session["status"] for session in run["sessions"]] == ["done", "done"]
    assert statuses[0] == "running" and statuses[-1] == "completed"
    assert run["finishedAt"] >= run["startedAt"]


def test_nodes_side_by_side_run_together_and_a_join_waits_for_all(monkeypatch) -> None:
    monkeypatch.setattr("cleo.workflows.engine.os.cpu_count", lambda: 2)
    script = Script()
    definition = graph([agent("a"), agent("b"), agent("c")],
                       ["start>a", "start>b", "a>c", "b>c", "c>end"])
    run, _ = carry(run_of(definition), script)
    assert run["status"] == "completed" and script.most == 2
    assert script.seen[-1] == ("c", None, None, (("a", "a done"), ("b", "b done")))


def test_human_review_waits_for_all_inputs_and_resumes_from_the_saved_decision() -> None:
    definition = graph(
        [agent("edit", access="write"), agent("test"), agent("review", human=True), agent("ship")],
        ["start>edit", "start>test", "edit>review", "test>review", "review>ship", "ship>end"])
    script = Script()
    run, statuses = carry(run_of(definition), script)
    assert statuses[-1] == "waiting" and "finishedAt" not in run and not leave(run)
    review, = run["reviews"]
    assert review["nodeId"] == "review"
    assert review["inputs"] == [{"role": "edit", "text": "edit done"},
                                {"role": "test", "text": "test done"}]
    assert [s["nodeId"] for s in run["sessions"]] == ["edit", "test"]

    run = json.loads(json.dumps(run))
    decide_review(run, review["id"], "approve", "  仅发布测试版  ")
    saved, = run["reviews"]
    assert saved["decision"] == "approve" and saved["note"] == "仅发布测试版"
    assert saved["decidedAt"] >= saved["requestedAt"]
    # A quit between recording approval and opening the next session is resumable too.
    assert leave(run)
    carry(run, script)
    assert run["status"] == "completed" and run["result"] == "ship done"
    assert [s[0] for s in script.seen] == ["edit", "test", "ship"]
    (role, text), = script.of("ship")[0].inputs
    assert role == "review" and "edit done" in text and "test done" in text
    assert text.endswith("仅发布测试版")


def test_only_the_approved_branch_advances_and_rejection_is_terminal() -> None:
    definition = graph(
        [agent("a", human=True), agent("b", human=True), agent("do"), agent("publish")],
        ["start>a", "start>b", "a>do", "do>publish", "b>publish", "publish>end"])
    script = Script()
    run, _ = carry(run_of(definition), script)
    a, b = run["reviews"]
    assert run["status"] == "waiting" and not script.seen and not a["inputs"]
    decide_review(run, a["id"], "approve")
    carry(run, script)
    assert run["status"] == "waiting" and run["reviews"] == [a, b]
    assert [s[0] for s in script.seen] == ["do"]
    with pytest.raises(ValueError):
        decide_review(run, a["id"], "reject")
    decide_review(run, b["id"], "reject", "Wait for the next release.")
    assert b["decision"] == "reject" and b["note"] == "Wait for the next release."
    assert run["status"] == "rejected" and run["finishedAt"] == b["decidedAt"]
    with pytest.raises(ValueError):
        decide_review(run, b["id"], "approve")
    carry(run, script)
    assert run["status"] == "rejected" and not script.of("publish")


def test_review_survives_an_independent_failure_and_cannot_be_skipped_on_retry() -> None:
    definition = graph(
        [agent("review", human=True), agent("check", access="write"), agent("do")],
        ["start>review", "start>check", "check>do", "review>do", "do>end"])
    script = Script(check=[NodeFailed("retry me"), "ok"])
    run, _ = carry(run_of(definition), script)
    assert run["status"] == "failed"
    review, = run["reviews"]
    with pytest.raises(ValueError):
        decide_review(run, review["id"], "approve")
    carry(run, script)
    assert run["status"] == "waiting" and run["reviews"] == [review]
    pending = copy.deepcopy(run)
    for review_id, decision, note in [
        ("wrong-id", "approve", ""), (review["id"], "pass", ""),
        (review["id"], "approve", "x" * 2001), (review["id"], "reject", None),
    ]:
        with pytest.raises(ValueError):
            decide_review(run, review_id, decision, note)
    carry(run, script)
    assert run == pending and not script.of("do")
    decide_review(run, review["id"], "approve")
    carry(run, script)
    assert [t[0] for t in script.seen] == ["check", "check", "do"]


def test_approving_a_final_reply_preserves_the_deliverable() -> None:
    definition = graph([agent("write"), agent("sign", human=True)],
                       ["start>write", "write>sign", "sign>end"])
    script = Script(write="The exact reply.")
    run, _ = carry(run_of(definition), script)
    decide_review(run, run["reviews"][0]["id"], "approve")
    carry(run, script)
    assert run["result"] == "The exact reply."


def test_a_judge_sends_the_work_round_again_until_it_passes() -> None:
    script = Script(judge=[Handoff("fix it", verdict="revise"), Handoff("fine", verdict="pass")])
    definition = graph([agent("plan"), agent("judge"), agent("do")],
                       ["start>plan", "plan>judge", "judge>do", "do>end", "judge>plan*3"])
    run, _ = carry(run_of(definition), script)
    assert run["status"] == "completed" and run["rounds"] == {"e4": 2}
    assert [(seen[0], seen[1]) for seen in script.seen] == [
        ("plan", 1), ("judge", 1), ("plan", 2), ("judge", 2), ("do", None)]
    assert script.seen[2][3] == (("judge", "fix it"),), "the second round reads the verdict"
    assert [s.get("verdict") for s in run["sessions"]] == [None, "revise", None, "pass", None]


def test_rounds_that_run_out_stop_the_run_or_carry_on_as_the_loop_says() -> None:
    links = ["start>plan", "plan>judge", "judge>end", "judge>plan*2"]
    stop, _ = carry(run_of(graph([agent("plan"), agent("judge")], links)),
                    Script(judge=Handoff("no", verdict="revise")))
    assert stop["status"] == "failed" and "2" in stop["error"]
    going = graph([agent("plan"), agent("judge")], links)
    going.edges[-1].loop.on_exhausted = "continue"
    carried, _ = carry(run_of(going), Script(judge=Handoff("no", verdict="revise")))
    assert (carried["status"], carried["result"]) == ("completed", "no")


def test_a_node_runs_once_per_item_of_the_list_before_it() -> None:
    script = Script(list=Handoff("three things", items=("x", "y", "z")),
                    item=lambda task: f"did {task.item}")
    definition = graph([agent("list"), agent("item", each=2), agent("last")],
                       ["start>list", "list>item", "item>last", "last>end"])
    run, _ = carry(run_of(definition), script)
    assert run["status"] == "completed"
    assert sorted(seen[2] for seen in script.seen if seen[0] == "item") == ["x", "y"]
    assert script.seen[-1][3] == (("item", "【x】\ndid x\n\n【y】\ndid y"),)
    empty, _ = carry(run_of(definition), Script(list="no list here"))
    assert empty["status"] == "failed" and len(empty["sessions"]) == 4, "tried, then three retries"


def test_a_failed_node_is_tried_again_three_times_while_its_neighbours_finish() -> None:
    definition = graph([agent("a"), agent("b"), agent("c")],
                       ["start>a", "start>b", "a>c", "b>c", "c>end"])
    recovered, _ = carry(run_of(definition), Script(a=[NodeFailed("limit"), "a at last"]))
    assert recovered["status"] == "completed"
    assert [s["status"] for s in recovered["sessions"] if s["nodeId"] == "a"] == ["failed", "done"]

    script = Script(a=NodeFailed("limit"))
    run, _ = carry(run_of(definition), script)
    assert run["status"] == "failed" and "limit" in run["error"]
    by_node = {node: [s["status"] for s in run["sessions"] if s["nodeId"] == node]
               for node in "abc"}
    assert by_node == {"a": ["failed"] * 4, "b": ["done"], "c": []}

    # Taken up again, only what did not finish runs.
    script.replies["a"] = "a now"
    script.seen.clear()
    carry(run, script)
    assert run["status"] == "completed" and [seen[0] for seen in script.seen] == ["a", "c"]


def test_a_run_left_by_a_quit_is_paused_and_goes_on_from_its_node() -> None:
    definition = graph([agent("a"), agent("b")], ["start>a", "a>b", "b>end"])
    saved: list[dict] = []

    async def changed(current: dict) -> None:
        # What the file on disk holds at the moment the app quits: b has just started.
        if not saved and current["sessions"] and current["sessions"][-1]["nodeId"] == "b":
            saved.append(copy.deepcopy(current))

    asyncio.run(execute(run_of(definition), Script(), changed))
    run = saved[0]
    assert run["status"] == "running" and run["sessions"][-1]["status"] == "running"
    assert leave(run) and not leave(run)
    assert (run["status"], run["sessions"][-1]["status"]) == ("paused", "cancelled")
    script = Script()
    carry(run, script)
    assert run["status"] == "completed" and [seen[0] for seen in script.seen] == ["b"]


def test_stopping_cancels_every_session_and_the_run(monkeypatch) -> None:
    monkeypatch.setattr("cleo.workflows.engine.os.cpu_count", lambda: 2)
    definition = graph([agent("a"), agent("b")], ["start>a", "start>b", "a>end", "b>end"])
    run = run_of(definition)

    async def scenario() -> None:
        async def runner(task) -> Handoff:
            await asyncio.sleep(30)
            return Handoff("never")

        async def changed(_run) -> None:
            pass

        task = asyncio.create_task(execute(run, runner, changed))
        await asyncio.sleep(0.05)
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await task

    asyncio.run(scenario())
    assert run["status"] == "cancelled"
    assert [session["status"] for session in run["sessions"]] == ["cancelled", "cancelled"]


@pytest.mark.parametrize(("cpus", "peak"), [(1, 1), (6, 6), (12, 7), (None, 4)])
def test_concurrent_sessions_scale_with_host_capacity(monkeypatch, cpus, peak) -> None:
    monkeypatch.setattr("cleo.workflows.engine.os.cpu_count", lambda: cpus)
    names = [f"n{index}" for index in range(7)]
    definition = graph([agent(name) for name in names],
                       [link for name in names for link in (f"start>{name}", f"{name}>end")])
    script = Script()
    run, _ = carry(run_of(definition), script)
    assert run["status"] == "completed" and script.most == peak


def test_user_chosen_rounds_and_items_control_the_work(monkeypatch) -> None:
    monkeypatch.setattr("cleo.workflows.engine.os.cpu_count", lambda: 6)
    definition = graph(
        [agent("plan"), agent("judge"), agent("item", each=13)],
        ["start>plan", "plan>judge", "judge>plan*10", "judge>item", "item>end"])
    items = tuple(str(index) for index in range(20))
    script = Script(judge=lambda task: Handoff(
        "review", verdict="pass" if task.round == 10 else "revise", items=items))
    run, _ = carry(run_of(definition), script)
    assert run["status"] == "completed" and script.most == 6
    assert len(script.of("judge")) == 10
    assert [task.item for task in script.of("item")] == list(items[:13])


def test_retry_preserves_completed_items_and_explicitly_resumes_a_write() -> None:
    definition = graph([agent("list"), agent("apply", each=2, access="write")],
                       ["start>list", "list>apply", "apply>end"])
    script = Script(list=Handoff("items", items=("first", "second")))

    def apply(task):
        if task.item == "second":
            raise NodeFailed("save failed")
        return Handoff("saved first")

    script.replies["apply"] = apply
    run, _ = carry(run_of(definition), script)
    assert run["status"] == "failed"
    assert [t[2] for t in script.seen if t[0] == "apply"] == ["first", "second"]
    script.seen.clear()
    script.replies["apply"] = "saved second"
    carry(run, script)
    assert [t[2] for t in script.seen] == ["second"]
    assert run["result"] == "【first】\nsaved first\n\n【second】\nsaved second"


def test_each_judge_submits_verdict_and_items_for_each_copy() -> None:
    definition = graph(
        [agent("list"), agent("review", each=2), agent("worker", each=2)],
        ["start>list", "list>review", "review>list*2", "review>worker", "worker>end"])
    def review(task):
        assert task.judge and task.lists
        return Handoff("feedback", verdict="revise" if task.item == "a" and task.round == 1
                       else "pass", items=(task.item.upper(),))
    script = Script(list=Handoff("items", items=("a", "b")), review=review)
    run, _ = carry(run_of(definition), script)
    assert run["status"] == "completed"
    assert [t[1] for t in script.seen if t[0] == "review"] == [1, 1, 2, 2]
    assert [t[2] for t in script.seen if t[0] == "worker"] == ["A", "B"]


def test_a_node_of_a_loop_knows_its_round_and_goes_on_in_its_session() -> None:
    script = Script(judge=[Handoff("fix it", verdict="revise"), Handoff("fine", verdict="pass")])
    definition = graph([agent("plan"), agent("judge"), agent("do")],
                       ["start>plan", "plan>judge", "judge>do", "do>end", "judge>plan*3"])
    run, _ = carry(run_of(definition), script)
    plans, judges, (do,) = script.of("plan"), script.of("judge"), script.of("do")
    assert [(t.round, t.rounds) for t in plans + judges] == [(1, 3), (2, 3)] * 2
    assert (do.round, do.rounds, do.resume, do.previous) == (None, None, None, None)
    first, again = plans
    assert (first.resume, first.previous, first.sent_back, first.news) == (None, None, False, ())
    # Back at the node: its own last output, the session it ran in, and only what is new.
    assert (again.previous, again.sent_back) == ("plan done", True)
    assert again.resume == first.session["threadId"] == again.session["threadId"]
    assert again.inputs == again.news == (("judge", "fix it"),)
    judged = judges[1]
    assert (judged.previous, judged.resume) == ("fix it", judges[0].session["threadId"])
    assert judged.inputs == judged.news == (("plan", "plan done"),) and not judged.sent_back
    assert [s["threadId"] for s in run["sessions"]].count(first.session["threadId"]) == 2


def test_a_new_session_each_round_a_retry_and_a_copy_per_item_start_anew() -> None:
    links = ["start>plan", "plan>judge", "judge>end", "judge>plan*3"]
    script = Script(judge=[Handoff("fix it", verdict="revise"), NodeFailed("limit"),
                           Handoff("fine", verdict="pass")])
    carry(run_of(graph([agent("plan", fresh=True), agent("judge")], links)), script)
    again = script.of("plan")[1]
    assert (again.resume, again.previous, again.round) == (None, "plan done", 2)
    first, failed, retried = script.of("judge")
    assert failed.resume == first.session["threadId"], "its second round goes on"
    assert (retried.resume, retried.previous, retried.round) == (None, "fix it", 2)

    # A node that may edit is not tried again by itself; the user's retry starts anew too.
    script = Script(judge=Handoff("fix it", verdict="revise"),
                    plan=["first plan", NodeFailed("limit"), "second plan"])
    run, _ = carry(run_of(graph([agent("plan", access="write"), agent("judge")], links)), script)
    assert run["status"] == "failed" and script.of("plan")[1].resume is not None
    carry(run, script)
    taken_up = script.of("plan")[2]
    assert (taken_up.resume, taken_up.previous, taken_up.round) == (None, "first plan", 2)

    each = graph([agent("list"), agent("review", each=2)],
                 ["start>list", "list>review", "review>list*2", "review>end"])
    script = Script(list=Handoff("items", items=("a", "b")),
                    review=lambda task: Handoff(f"{task.item} {task.round}", verdict="revise"
                                                if task.round == 1 else "pass"))
    carry(run_of(each), script)
    copies = script.of("review")[2:]
    assert [(t.item, t.previous, t.resume) for t in copies] == [("a", "a 1", None),
                                                                ("b", "b 1", None)]


def test_a_loop_taken_up_after_its_rounds_ran_out_goes_on_counting() -> None:
    definition = graph([agent("plan"), agent("judge")],
                       ["start>plan", "plan>judge", "judge>end", "judge>plan*2"])
    script = Script(judge=Handoff("no", verdict="revise"))
    run, _ = carry(run_of(definition), script)
    assert run["status"] == "failed" and "2 rounds" in run["error"]
    carry(run, script)
    assert run["status"] == "failed" and "4 rounds" in run["error"] and run["rounds"] == {"e3": 4}
    assert [(t.round, t.rounds) for t in script.of("judge")] == [(1, 2), (2, 2), (3, 4), (4, 4)]
    assert [s["round"] for s in run["sessions"] if s["nodeId"] == "judge"] == [1, 2, 3, 4]
    third = script.of("plan")[2]
    assert (third.previous, third.sent_back) == ("plan done", True)
    assert third.resume == script.of("plan")[1].session["threadId"]


def test_a_judge_is_handed_what_its_loop_was_given() -> None:
    script = Script(judge=[Handoff("no", verdict="revise"), Handoff("yes", verdict="pass")])
    definition = graph([agent("criteria"), agent("fix"), agent("judge")],
                       ["start>criteria", "criteria>fix", "fix>judge", "judge>end", "judge>fix*2"])
    run, _ = carry(run_of(definition), script)
    assert run["status"] == "completed"
    first, second = script.of("judge")
    assert first.inputs == second.inputs == (("criteria", "criteria done"), ("fix", "fix done"))
    assert second.news == (("fix", "fix done"),), "the criteria did not change"
    fixed = script.of("fix")[1]
    assert fixed.inputs == (("criteria", "criteria done"), ("judge", "no"))
    assert fixed.news == (("judge", "no"),)
