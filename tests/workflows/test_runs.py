"""A `/workflow` turn against a real session store and a harness that answers from a table."""

import asyncio
import json
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest

from cleo.config.settings import ProductivitySettings
from cleo.desktop.projection import timeline_from_events
from cleo.desktop.service import DesktopService
from cleo.desktop.workflow_runs import node_options
from cleo.harnesses.capabilities import Capability
from cleo.sessions.store import SessionStore
from cleo.workflows.engine import NodeFailed
from cleo.workflows.models import Node
from cleo.workflows.receipts import VERDICT_TOOL, _submit, current_receipt
from tests.workflows.test_workflows import agent, graph

KINDS = {"codex": "codex_sdk", "claude": "claude_sdk", "opencode": "acp"}


class Harnesses:
    """Stands in for the harness adapter: a session per call, a reply per node."""

    def __init__(self, store: SessionStore, replies: dict[str, object]) -> None:
        self.store = store
        self.replies = replies
        self.options: dict[str, dict] = {}
        self.use_prepared: list[bool] = []
        self.prompts: dict[str, str] = {}
        # Every message a session was given, in order.
        self.said: dict[str, list[str]] = {}
        self.closed: list[str] = []
        self.asked: list[str] = []
        self.restored: list[str] = []
        self.restorable = True
        self.count = 0

    async def create_session(self, provider, *, project_path, model, project, use_prepared=True):
        self.use_prepared.append(use_prepared)
        self.count += 1
        session_id = f"node-{self.count}"
        self.store.create_session(session_id=session_id, space="productivity", project=project,
                                  provider=provider, owner_type="user", cwd=project_path)
        self.options[session_id] = {"model": model}
        return SimpleNamespace(id=session_id)

    async def restore_session(self, session_id):
        if not self.restorable:
            raise RuntimeError("no rollout found")
        self.restored.append(session_id)
        return SimpleNamespace(id=session_id)

    def session_provider_type(self, session_id):
        return KINDS[self.store.load_manifest(session_id)["provider"]]

    def session_capabilities(self, _session_id):
        return frozenset({Capability.USER_APPROVALS})

    async def enable_user_approvals(self, session_id):
        self.asked.append(session_id)

    async def update_session_options(self, session_id, **changes):
        self.options[session_id].update(changes)

    async def prompt(self, session_id, prompt, on_event=None):
        self.prompts[session_id] = prompt
        self.said.setdefault(session_id, []).append(prompt)
        role = self.store.load_manifest(session_id)["title"].split(" · ")[0]
        reply = self.replies.get(role, f"{role} done")
        if isinstance(reply, list):
            reply = reply.pop(0) if len(reply) > 1 else reply[0]
        if isinstance(reply, Exception):
            return SimpleNamespace(status="failed", response="", error=str(reply))
        if isinstance(reply, dict):
            # A judge hands its verdict to the receipt of this attempt, as the MCP tool does.
            _submit(current_receipt.get(), VERDICT_TOOL, reply)
            reply = ""
        return SimpleNamespace(status="completed", response=reply, error=None)

    async def cancel(self, _session_id):
        pass

    async def close(self, session_id):
        self.closed.append(session_id)


@pytest.fixture
def desk(tmp_path):
    store = SessionStore(tmp_path / "memory", tmp_path / "memory" / "sessions.sqlite3")
    settings = SimpleNamespace(DATA_DIR=tmp_path / "data", MEMORY_DIR=tmp_path / "memory",
                               productivity=ProductivitySettings())
    harnesses = Harnesses(store, {})
    service = DesktopService(settings_model=settings, store=store, runtime=SimpleNamespace(),
                             adapter=harnesses)
    service.get_productivity_models = AsyncMock(return_value={
        "models": [{"id": "opus", "supportedEfforts": ["high"]}]})
    store.create_session(session_id="talk", space="productivity", project="general",
                         provider="codex", owner_type="user", cwd=str(tmp_path))
    store.update_manifest("talk", runtime_options={"model": "gpt", "effort": "low"})
    return SimpleNamespace(service=service, store=store, harnesses=harnesses)


def turn(desk, prompt: str) -> list[dict]:
    seen: list[dict] = []

    async def emit(event: dict) -> None:
        seen.append(json.loads(json.dumps(event)))

    asyncio.run(desk.service._workflow_runs.turn(desk.store.load_manifest("talk"), prompt, emit))
    return seen


def save(desk, definition) -> None:
    asyncio.run(desk.service.save_workflow(definition=definition.model_dump(by_alias=True)))


def card(desk) -> dict:
    items = [item for item in timeline_from_events(desk.store.read_events("talk"))
             if item["type"] == "workflow"]
    assert len(items) == 1, "a run is one item, however many times it changed"
    return items[0]["run"]


def test_a_workflow_runs_in_the_conversation_with_a_session_per_node(desk) -> None:
    save(desk, graph([agent("plan", harness="claude", model="opus", effort="high"),
                      agent("do", access="write", permission="ask")],
                     ["start>plan", "plan>do", "do>end"]))
    seen = turn(desk, "/workflow wf add paging to the export")

    assert [event["type"] for event in seen][:2] == ["turn-started", "upsert-item"]
    assert seen[0]["item"]["content"] == "add paging to the export"
    assert seen[-1] == {"type": "done", "summary": "w"}
    assert seen[-2]["item"]["role"] == "assistant" and seen[-2]["item"]["content"] == "do done"

    run = card(desk)
    assert run["status"] == "completed" and "progress" not in run and "threadId" not in run
    plan, do = run["sessions"]
    assert (plan["threadId"], plan["executor"]) == ("node-1", "claude · opus")
    assert plan["status"] == "done"
    assert do["executor"] == "codex · gpt", "a node without a harness follows the conversation"

    # Each node session is a conversation of its own under the one the workflow ran in.
    first = desk.store.load_manifest("node-1")
    assert (first["parent_session_id"], first["title"]) == ("talk", "plan")
    assert first["workflow_session"] == {"runId": run["id"], "nodeId": "plan",
                                         "sessionId": plan["id"]}
    # Reading is enforced; a node that may edit runs under its permission preset.
    assert desk.harnesses.options["node-1"] == {"model": "opus", "approval_mode": "plan",
                                                "effort": "high"}
    assert desk.harnesses.options["node-2"] == {"model": "gpt", "sandbox": "workspace-write",
                                                "approval_mode": "user", "effort": "low"}
    assert desk.harnesses.asked == ["node-2"] and desk.harnesses.closed == ["node-1", "node-2"]
    assert desk.harnesses.use_prepared == [False, False]
    assert "From plan:\nplan done" in desk.harnesses.prompts["node-2"]

    talk = desk.store.load_manifest("talk")
    assert (talk["status"], talk["title"]) == ("completed", "add paging to the export")
    messages = [item for item in timeline_from_events(desk.store.read_events("talk"))
                if item["type"] == "message"]
    assert [(item["role"], item["content"]) for item in messages] == [
        ("user", "add paging to the export"), ("assistant", "do done")]


def test_a_failed_run_is_taken_up_again_in_the_same_card(desk) -> None:
    save(desk, graph([agent("a"), agent("b")], ["start>a", "a>b", "b>end"]))
    desk.harnesses.replies["b"] = RuntimeError("usage limit")
    seen = turn(desk, "/workflow wf review the change")
    run = card(desk)
    assert run["status"] == "failed" and "usage limit" in run["error"]
    assert [session["status"] for session in run["sessions"]] == ["done"] + ["failed"] * 4
    assert seen[-1]["type"] == "error" and desk.store.load_manifest("talk")["status"] == "failed"

    # The saved outputs and lesson snapshot must stay in the project they came from.
    moved = {**desk.store.load_manifest("talk"), "project": "elsewhere"}
    with pytest.raises(ValueError):
        asyncio.run(desk.service._workflow_runs.turn(moved, "/workflow retry", AsyncMock()))
    desk.harnesses.replies["b"] = "b at last"
    seen = turn(desk, "/workflow retry")
    assert seen[0]["item"]["content"] == "从失败处重试"
    run = card(desk)
    assert (run["status"], run["result"]) == ("completed", "b at last")
    assert desk.harnesses.count == 6, "only the node that failed ran again"
    with pytest.raises(ValueError):
        turn(desk, "/workflow retry")


LOOP = ["start>plan", "plan>judge", "judge>plan*3", "judge>end"]
VERDICTS = [{"verdict": "revise", "feedback": "fix it"}, {"verdict": "pass", "feedback": "fine"}]


def children(desk) -> list[str]:
    return sorted(row["title"] for row in desk.store.list_sessions() if row["id"] != "talk")


def test_a_node_in_a_loop_goes_on_in_one_session_round_after_round(desk) -> None:
    save(desk, graph([agent("plan"), agent("judge")], LOOP))
    desk.harnesses.replies["judge"] = list(VERDICTS)
    turn(desk, "/workflow wf plan the export")

    run = card(desk)
    assert (run["status"], run["result"], run["rounds"]) == ("completed", "fine", {"e2": 2})
    # A record per round, as the run panel shows them, in two sessions.
    assert [(s["threadId"], s["round"], s.get("verdict")) for s in run["sessions"]] == [
        ("node-1", 1, None), ("node-2", 1, "revise"), ("node-1", 2, None), ("node-2", 2, "pass")]
    assert desk.harnesses.count == 2 and desk.harnesses.restored == ["node-1", "node-2"]
    assert children(desk) == ["judge", "plan"], "one conversation per node, named for the node"
    assert desk.store.load_manifest("node-1")["workflow_session"]["sessionId"] == \
        run["sessions"][2]["id"], "the conversation points at the round it is in"
    # The second round is one more message: the round and what it produced.
    first, second = desk.harnesses.said["node-1"]
    assert first.startswith("plan instructions\n\nTask:\nplan the export\n\nThis is round 1 of 3.")
    assert second == ("This is round 2 of 3. Address what the review below asks for."
                      "\n\nFrom judge:\nfix it")
    assert desk.harnesses.said["node-2"][1] == "\n\n".join([
        "This is round 2 of 3.", "From plan:\nplan done",
        "Call submit_workflow_verdict with your pass or revise decision and feedback."])
    # Each round is held to the node's limits again, and closed.
    assert desk.harnesses.options["node-1"]["sandbox"] == "read-only"
    assert desk.harnesses.closed == ["node-1", "node-2", "node-1", "node-2"]


def test_a_session_that_cannot_be_restored_or_is_not_kept_starts_anew_with_its_last_output(desk):
    save(desk, graph([agent("plan"), agent("judge")], LOOP))
    desk.harnesses.replies["judge"] = list(VERDICTS)
    desk.harnesses.restorable = False
    turn(desk, "/workflow wf plan the export")
    assert card(desk)["status"] == "completed" and desk.harnesses.count == 4
    assert children(desk) == ["judge", "judge · 第 2 轮", "plan", "plan · 第 2 轮"]
    again = desk.harnesses.said["node-3"][0]
    assert again.startswith("plan instructions\n\nTask:\nplan the export\n\nThis is round 2 of 3.")
    assert "What you handed back last round:\nplan done\n\nFrom judge:\nfix it" in again

    # A node set to a new session each round never asks for the old one.
    desk.harnesses.restorable = True
    save(desk, graph([agent("plan", fresh=True), agent("judge", fresh=True)], LOOP))
    desk.harnesses.replies["judge"] = list(VERDICTS)
    turn(desk, "/workflow wf plan it again")
    assert desk.harnesses.count == 8 and desk.harnesses.restored == []
    assert "What you handed back last round:\nfix it" in desk.harnesses.said["node-8"][0]
    assert desk.store.load_manifest("node-5")["title"] == "plan · 第 1 轮"


def test_writable_workflow_shares_the_workspace_with_ordinary_turns(desk, tmp_path):
    service = desk.service
    service.settings.active_directory_profile = SimpleNamespace(root_path=tmp_path)
    peer = desk.store.create_session(session_id="other", space="productivity", project="general",
                                     provider="codex", owner_type="user", cwd=str(tmp_path))
    save(desk, graph([agent("edit", access="write")], ["start>edit", "edit>end"]))

    async def emit(event):
        if event["type"] == "turn-started":
            with pytest.raises(ValueError):
                await service.undo_changes(thread_id="other")
            with pytest.raises(ValueError):
                await service.reset_workspace()
            await service._claim_workspace(peer)
            assert all(desk.store.load_manifest(key)["undo_checkpoint_shared"]
                       for key in ("talk", "other"))

    asyncio.run(service._workflow_runs.turn(desk.store.load_manifest("talk"),
                                            "/workflow wf edit", emit))


def test_delegated_node_approval_round_trips_through_the_conversation(desk):
    from cleo.routing.approvals import worker_approval
    from cleo.routing.catalog import atomic_json

    save(desk, graph([agent("edit", access="write", delegation="on")], ["start>edit", "edit>end"]))
    desk.harnesses.resolve_approval = AsyncMock()

    async def prompt(node_id, text, on_event=None):
        task_id = "task_" + "a" * 32
        desk.store.create_session(session_id="worker", space="productivity", project="general",
                                  provider="codex", owner_type="user")
        desk.store.update_manifest("worker", parent_session_id=node_id, routing_task_id=task_id)
        atomic_json(desk.store.memory_root / ".routing" / "tasks" / f"{task_id}.json", {
            "parent_session_id": node_id, "status": "running",
            "attempts": [{"session_id": "worker", "status": "running"}]})
        request = {"id": "edit-file", "availableDecisions": ["accept", "cancel"]}
        await worker_approval(desk.store, desk.harnesses, node_id, "worker", task_id, request)
        return SimpleNamespace(status="completed", response="done", error=None)

    async def emit(event):
        if event["type"] == "approval-request":
            request = event["request"]
            assert request["threadId"] == "talk"
            await desk.service.resolve_approval(thread_id="talk", approval_id=request["id"],
                                                decision="accept")

    desk.harnesses.prompt = prompt
    parent = desk.store.load_manifest("talk")
    workflow_turn = desk.service._workflow_runs.turn(parent, "/workflow wf edit", emit)
    asyncio.run(asyncio.wait_for(workflow_turn, timeout=5))
    desk.harnesses.resolve_approval.assert_awaited_once_with("worker", "edit-file", "accept")


def test_a_run_the_app_quit_under_is_paused_and_continued(desk) -> None:
    save(desk, graph([agent("a"), agent("b")], ["start>a", "a>b", "b>end"]))
    runs = desk.service._workflow_runs
    turn(desk, "/workflow wf the task")
    run = runs.load(card(desk)["id"])
    # As the files were when the app quit while b was running.
    run.update(status="running")
    run["sessions"][-1].update(status="running")
    run["progress"]["done"] = ["a"]
    for key in ("result", "finishedAt"):
        run.pop(key)
    runs._save(run)
    runs._marker(run["id"]).touch()
    runs._swept = False

    runs.sweep()
    paused = card(desk)
    assert (paused["status"], paused["sessions"][-1]["status"]) == ("paused", "cancelled")
    assert not runs._marker(run["id"]).exists()
    seen = turn(desk, "/workflow retry")
    assert seen[0]["item"]["content"] == "继续"
    assert card(desk)["status"] == "completed" and desk.harnesses.count == 3


def test_what_cannot_run_is_refused_before_anything_is_written(desk) -> None:
    save(desk, graph([agent("a")], ["start>a"]))
    before = len(desk.store.read_events("talk"))
    for prompt in ("/workflow missing do it", "/workflow wf", "/workflow wf do it",
                   "/workflow retry"):
        with pytest.raises(ValueError):
            turn(desk, prompt)
    assert len(desk.store.read_events("talk")) == before and desk.harnesses.count == 0


def test_a_nodes_limits_become_native_options() -> None:
    reader = Node(id="n", role="Reader")
    writer = Node(id="n", role="Writer", access="write", permission="review")
    assert node_options("codex_sdk", reader, effort=None, speed="fast") == {
        "sandbox": "read-only", "approval_mode": "deny_all", "service_tier": "fast"}
    assert node_options("antigravity_sdk", reader, effort=None, speed=None) == {
        "approval_mode": "deny_all"}
    with pytest.raises(NodeFailed):
        node_options("acp", reader, effort=None, speed=None)
    assert node_options("claude_sdk", writer, effort="high", speed=None) == {
        "approval_mode": "auto", "effort": "high"}
    assert node_options("antigravity_sdk", writer, effort=None, speed=None) == {
        "approval_mode": "user"}, "a preset the harness lacks falls back to asking"
    assert node_options("acp", writer, effort=None, speed=None) == {}


def test_a_workflow_handed_back_in_a_reply_becomes_a_card(desk) -> None:
    from tests.workflows.test_authoring import REPLY

    def say(text: str) -> list[dict]:
        desk.store.append_events(
            space="productivity", project="general", session_id="talk", events=[
                {"type": "user_message", "actor": "agent", "content": "/create-workflow twice"},
                {"type": "assistant_message", "actor": "codex", "content": text}])
        seen: list[dict] = []

        async def emit(event: dict) -> None:
            seen.append(event)

        manifest = desk.store.load_manifest("talk")
        asyncio.run(desk.service._workflow_runs.propose(manifest, emit))
        return seen

    assert say("What should the reviewers look at?") == []
    seen = say(REPLY)
    assert seen[0]["item"]["type"] == "workflow-proposal"
    assert seen[0]["item"]["definition"]["name"] == "Plan, refute, build"
    cards = [item for item in timeline_from_events(desk.store.read_events("talk"))
             if item["type"] == "workflow-proposal"]
    assert [card["definition"]["origin"] for card in cards] == ["drafted"]
    assert asyncio.run(desk.service.get_workflow_library())["workflows"] == [], "nothing is saved"
    assert say("```cleo-workflow\n{}\n```")[0]["item"]["type"] == "notice"


def test_a_node_is_drafted_in_a_session_that_reads_and_is_not_kept(desk, tmp_path) -> None:
    desk.service.settings.active_directory_profile = SimpleNamespace(root_path=tmp_path)
    desk.service.settings.productivity = SimpleNamespace(default_provider="codex")
    definition = graph([agent("Planner"), agent("blank")],
                       ["start>Planner", "Planner>blank", "blank>end"]).model_dump(by_alias=True)

    async def prompt(session_id, request, on_event=None):
        desk.harnesses.prompts[session_id] = request
        fields = '{"role": "Reviewer", "instructions": "Find gaps.", "access": "read"}'
        return SimpleNamespace(status="completed", error=None,
                               response=f"```cleo-node\n{fields}\n```")

    desk.harnesses.prompt = prompt
    fields = asyncio.run(desk.service.draft_workflow_node(
        intent="check the plan", definition=definition, node_id="blank"))
    assert fields == {"role": "Reviewer", "instructions": "Find gaps.", "access": "read"}
    assert "receives from: Planner" in desk.harnesses.prompts["node-1"]
    assert desk.harnesses.options["node-1"]["sandbox"] == "read-only"
    assert desk.harnesses.closed == ["node-1"]
    assert [row["id"] for row in desk.store.list_sessions()] == ["talk"]
    with pytest.raises(ValueError):
        asyncio.run(desk.service.draft_workflow_node(intent=" ", definition=definition,
                                                     node_id="blank"))


def test_a_node_apart_from_the_others_gets_a_worktree_that_is_kept(tmp_path) -> None:
    import subprocess

    from cleo.desktop.workflow_runs import add_worktree

    def git(*arguments: str) -> str:
        return subprocess.run(["git", "-C", str(tmp_path), *arguments], check=True,
                              capture_output=True, text=True).stdout.strip()

    git("init", "-q", "-b", "main")
    (tmp_path / "a.txt").write_text("a\n", encoding="utf-8")
    git("add", "a.txt")
    git("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "first")
    path, branch = add_worktree(str(tmp_path), "abc123")
    assert branch == "cleo/workflow-abc123"
    assert (tmp_path / ".cleo/worktrees/workflow-abc123/a.txt").is_file()
    assert path.endswith("workflow-abc123") and branch in git("branch", "--list", branch)
    with pytest.raises(NodeFailed):
        add_worktree(str(tmp_path), "abc123")


def test_missing_model_or_unsupported_inherited_handoff_stops_before_the_first_node(desk):
    save(desk, graph([agent("first"), agent("later", harness="claude", model="absent")],
                     ["start>first", "first>later", "later>end"]))
    with pytest.raises(ValueError):
        turn(desk, "/workflow wf verify")
    assert desk.harnesses.count == 0
    save(desk, graph([agent("plan"), agent("judge")],
                     ["start>plan", "plan>judge", "judge>plan*2", "judge>end"]))
    desk.store.update_manifest("talk", provider="antigravity-sdk")
    with pytest.raises(ValueError):
        turn(desk, "/workflow wf verify")
    assert desk.harnesses.count == 0


def test_what_each_node_says_reaches_its_own_session_while_it_runs(desk, monkeypatch) -> None:
    """Two nodes side by side: each one's turn, streamed reply and tool reach the conversation's
    stream addressed to its own session, as they happen; an approval stays the conversation's."""
    from cleo.harnesses.models import AgentEvent

    monkeypatch.setattr("cleo.workflows.engine.os.cpu_count", lambda: 2)
    save(desk, graph([agent("a", access="write", permission="ask"), agent("b")],
                     ["start>a", "start>b", "a>end", "b>end"]))
    both = asyncio.Event()
    started: set[str] = set()
    seen: list[dict] = []

    async def prompt(session_id, text, on_event=None):
        turn_id = f"turn-{session_id}"

        async def say(kind, text=None, **data):
            await on_event(AgentEvent(provider="codex", type=kind, text=text,
                                      data={**data, "turn_id": turn_id}))

        await say("turn_started", text, turnId=turn_id)
        started.add(session_id)
        if len(started) == 2:
            both.set()
        # Neither goes on until both are under way, so their events interleave.
        await asyncio.wait_for(both.wait(), timeout=5)
        reply = f"{turn_id}:message:1"
        await say("assistant_message_chunk", "Reading ", stream="message", timeline_id=reply)
        await asyncio.sleep(0)
        await say("tool_call", payload={"item": {"id": "t1", "type": "commandExecution",
                                                 "command": "ls"}})
        await asyncio.sleep(0)
        if session_id == "node-1":
            await say("permission_request", payload={"id": "ask-1", "kind": "command"})
        await say("tool_result", payload={"item": {"id": "t1", "type": "commandExecution",
                                                   "status": "completed",
                                                   "aggregatedOutput": "notes.txt"}})
        await say("agent_message", f"done in {session_id}", timeline_id=reply)
        return SimpleNamespace(status="completed", response=f"done in {session_id}", error=None)

    async def emit(event):
        seen.append(json.loads(json.dumps(event)))

    desk.harnesses.prompt = prompt
    workflow_turn = desk.service._workflow_runs.turn(desk.store.load_manifest("talk"),
                                                     "/workflow wf look around", emit)
    asyncio.run(asyncio.wait_for(workflow_turn, timeout=5))

    sessions = {session["nodeId"]: session["threadId"] for session in card(desk)["sessions"]}
    assert sessions == {"a": "node-1", "b": "node-2"}
    live = [event for event in seen if event["type"] == "node-event"]
    for thread in sessions.values():
        mine = [event["event"] for event in live if event["threadId"] == thread]
        assert mine[0]["type"] == "turn-started"
        assert mine[0]["item"]["turnId"] == f"turn-{thread}"
        items = [event["item"] for event in mine[1:]]
        assert {event["type"] for event in mine[1:]} == {"upsert-item"}
        # Only this node's turn, and every update of its reply under one id.
        assert {item["turnId"] for item in items} == {f"turn-{thread}"}
        replies = [item["content"] for item in items if item["type"] == "message"]
        assert replies == ["Reading ", f"done in {thread}"]
        # The reply goes by the id it is saved under, so a page read meanwhile merges with it.
        assert {item["id"] for item in items if item["type"] == "message"} == {
            f"turn-{thread}:message:1"}
        tools = [item for item in items if item["type"] == "tool"]
        assert [tool["status"] for tool in tools] == ["running", "done"]
        assert tools[-1]["output"] == "notes.txt"
    order = [event["threadId"] for event in live]
    assert order != sorted(order), "the two nodes ran side by side"
    # The node's question for the user is the conversation's, never the node session's.
    asked = [event for event in seen if event["type"] == "approval-request"]
    assert [event["request"]["threadId"] for event in asked] == ["talk"]
    assert not any(event["event"]["type"].startswith("approval") for event in live)


def test_review_is_bound_to_one_pending_decision_in_the_original_conversation(desk):
    save(desk, graph([agent("plan"), agent("check", human=True), agent("ship", access="write")],
                     ["start>plan", "plan>check", "check>ship", "ship>end"]))
    seen = turn(desk, "/workflow wf check first")
    run = card(desk)
    assert run["status"] == "waiting" and seen[-1]["type"] == "done"
    assert desk.harnesses.count == 1
    review, = run["reviews"]
    assert review["inputs"] == [{"role": "plan", "text": "plan done"}]
    approve = f"/workflow @review {run['id']} {review['id']} approve"
    before = desk.store.read_events("talk")
    for invalid in ("/workflow retry", "/workflow wf replace", "/workflow @review",
                    approve.replace(run["id"], "wrong"), approve.replace(review["id"], "stale"),
                    approve.replace("approve", "maybe"), approve + " " + "x" * 2001):
        with pytest.raises(ValueError):
            turn(desk, invalid)
    runs = desk.service._workflow_runs
    parent = desk.store.load_manifest("talk")
    for changed in ({"id": "different"}, {"project": "moved"}):
        with pytest.raises(ValueError):
            asyncio.run(runs.turn({**parent, **changed}, approve, AsyncMock()))
    assert desk.store.read_events("talk") == before
    assert desk.harnesses.count == 1

    desk.service._claim_workspace = AsyncMock()
    turn(desk, approve.replace("approve", "reject") + " too early")
    desk.service._claim_workspace.assert_not_awaited()
    denied = card(desk)
    assert denied["status"] == "rejected"
    assert denied["reviews"][0]["note"] == "too early"
    assert denied["reviews"][0]["decision"] == "reject"
    assert denied["reviews"][0]["decidedAt"] >= review["requestedAt"]
    assert not runs._marker(run["id"]).exists()
    for replay in (approve, "/workflow retry"):
        with pytest.raises(ValueError):
            turn(desk, replay)
    assert desk.harnesses.count == 1


def test_step_experiment_keeps_baseline_hides_checks_and_reuses_written_work(desk):
    save(desk, graph([agent("prepare", access="write"), agent("answer")],
                     ["start>prepare", "prepare>answer", "answer>end"]))
    desk.harnesses.replies["answer"] = ["x" * 7000 + "legacy", "fixed"]
    turn(desk, "/workflow wf compare")
    source = card(desk)
    assert asyncio.run(desk.service.plan_workflow_fork(run_id=source["id"], node_id="answer")) == {
        "rerun": ["answer"], "reused": ["prepare"], "writes": []}
    desk.service._claim_workspace = AsyncMock()
    params = {"runId": source["id"], "nodeId": "answer", "instructions": "new strategy",
              "checks": ["legacy", "!legacy", "fixed", "hidden case"]}
    events = turn(desk, "/workflow @fork " + json.dumps(params))
    assert events[-1]["type"] == "done"
    desk.service._claim_workspace.assert_not_awaited()
    assert len(desk.harnesses.prompts) == 3
    assert "new strategy" in desk.harnesses.prompts["node-3"]
    assert "prepare done" in desk.harnesses.prompts["node-3"]
    assert "hidden case" not in desk.harnesses.prompts["node-3"]
    assert "hidden case" not in events[0]["item"]["content"]
    updates = [e["item"]["run"] for e in events if "run" in e.get("item", {})]
    assert all("checks" not in item["fork"] for item in updates[:-1])
    fork = updates[-1]["fork"]
    assert fork["truncated"] and fork["reused"] == ["prepare"]
    assert [(item["before"], item["after"]) for item in fork["checks"]] == [
        (True, False), (False, True), (False, True), (False, False)]
    assert desk.service._workflow_runs.load(source["id"])["result"] == source["result"]
    assert updates[-1]["id"] != source["id"]
    assert len([i for i in timeline_from_events(desk.store.read_events("talk"))
                if i["type"] == "workflow"]) == 2
    with pytest.raises(ValueError):
        turn(desk, "/workflow @fork " + json.dumps({**params, "nodeId": "prepare"}))
    with pytest.raises(ValueError):
        turn(desk, "/workflow @fork " + json.dumps({**params, "checks": ["!"]}))


def test_saved_lesson_only_reaches_its_step_and_fork_holds_original_context(desk):
    save(desk, graph([agent("one"), agent("two")], ["start>one", "one>two", "two>end"]))
    turn(desk, "/workflow wf first try")
    source = card(desk)
    lesson = asyncio.run(desk.service.save_workflow_lesson(
        run_id=source["id"], node_id="one", text="verify pagination"))
    assert asyncio.run(desk.service.get_workflow_lessons()) == [lesson]
    turn(desk, "/workflow wf try again")
    assert "verify pagination" in desk.harnesses.prompts["node-3"]
    assert "verify pagination" not in desk.harnesses.prompts["node-4"]
    run_id = desk.store.load_manifest("talk")["workflow_run_id"]
    asyncio.run(desk.service.forget_workflow_lesson(lesson_id=lesson["id"]))
    assert not asyncio.run(desk.service.get_workflow_lessons())
    turn(desk, "/workflow @fork " + json.dumps(
        {"runId": run_id, "nodeId": "one", "instructions": "New approach"}))
    assert "verify pagination" in desk.harnesses.prompts["node-5"]
    turn(desk, "/workflow wf try after deletion")
    assert "verify pagination" not in desk.harnesses.prompts["node-7"]
