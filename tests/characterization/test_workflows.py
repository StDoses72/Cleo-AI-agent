"""Custom workflows through the real backend process and a real ACP harness connection.

The scripted agent answers every prompt with ``ACP reply: <prompt>``, so a node's reply shows
what the node was told, and a ``/create-workflow`` reply carries the example block of the request.
A node marked as a judge hands its verdict back through the tools of its own MCP server.
"""

from __future__ import annotations

from typing import Any

from cleo.workflows.handoff import NODE_CONTEXT

from .support.backend import Backend
from .support.home import CleoHome
from .support.views import read_jsonl


def _node(key: str, role: str) -> dict[str, Any]:
    # The scripted harness is ACP: nothing holds a node on it to reading, so these may edit.
    return {"id": key, "role": role, "instructions": f"You are the {role}.", "harness": None,
            "model": None, "effort": None, "speed": None, "access": "write",
            "workspace": "shared", "delegation": "default", "permission": "ask", "each": None,
            "x": 0, "y": 0}


def _workflow() -> dict[str, Any]:
    return {"id": "wf-two-steps", "name": "Two steps", "description": "",
            "nodes": [_node("plan", "Planner"), _node("do", "Executor")],
            "edges": [{"id": "e0", "from": "start", "to": "plan"},
                      {"id": "e1", "from": "plan", "to": "do"},
                      {"id": "e2", "from": "do", "to": "end"}],
            "start": {"x": 0, "y": 0}, "end": {"x": 0, "y": 300}, "origin": "user"}


def _task(backend: Backend, home: CleoHome) -> dict[str, Any]:
    return backend.call("create_thread", space="productivity",
                        project_id_value="productivity:workspace",
                        project_path=str(home.workspace))


def _items(thread: dict[str, Any], kind: str) -> list[dict[str, Any]]:
    return [item for item in thread["items"] if item["type"] == kind]


def test_a_saved_workflow_runs_in_a_conversation(backend: Backend, cleo_home: CleoHome) -> None:
    saved = backend.call("save_workflow", definition=_workflow())
    library = backend.call("get_workflow_library")
    assert [item["id"] for item in library["workflows"]] == ["wf-two-steps"]
    scripted = next(item for item in library["harnesses"] if item["id"] == "scripted")
    assert (scripted["readOnly"], scripted["permissions"]) == (False, [])

    task = _task(backend, cleo_home)
    stream = backend.stream_turn(task["id"], f"/workflow {saved['id']} ship the export")
    assert stream.result(timeout=120) is None
    kinds = [event["type"] for event in stream.events]
    # Running a workflow is writing to the conversation: it goes up the sidebar first (#248).
    assert kinds[:2] == ["queried", "turn-started"] and kinds[-1] == "done"
    assert stream.events[1]["item"]["content"] == "ship the export"

    thread = backend.call("load_thread", thread_id=task["id"])
    (card,) = _items(thread, "workflow")
    run = card["run"]
    assert run["status"] == "completed" and "progress" not in run
    assert [(session["role"], session["status"]) for session in run["sessions"]] == [
        ("Planner", "done"), ("Executor", "done")]
    # The second node was handed what the first produced, and its reply is the run's result.
    assert "From Planner:" in run["result"] and "You are the Executor." in run["result"]
    messages = [(item["role"], item["content"]) for item in _items(thread, "message")]
    assert messages[0] == ("user", "ship the export")
    assert messages[-1] == ("assistant", run["result"])
    assert thread["status"] == "completed" and thread["title"] == "ship the export"

    # Each node session is a conversation under the one the workflow ran in.
    workspace = backend.call("load_workspace")
    nodes = [item for item in workspace["threads"] if item.get("parentId") == task["id"]]
    assert sorted(item["title"] for item in nodes) == ["Executor", "Planner"]
    planner = next(item for item in nodes if item["title"] == "Planner")
    assert planner["workflowSession"] == {
        "runId": run["id"], "nodeId": "plan", "sessionId": run["sessions"][0]["id"]}
    opened = backend.call("load_thread", thread_id=planner["id"])
    assert any("You are the Planner." in item["content"] for item in _items(opened, "message"))

    # Nothing is left to take up, and a workflow that is not there is refused.
    assert backend.call_error("stream_turn", thread_id=task["id"], prompt="/workflow retry",
                              attachments=None).name == "ValueError"
    assert backend.call_error("stream_turn", thread_id=task["id"], prompt="/workflow nope x",
                              attachments=None).name == "ValueError"


def test_a_node_session_follows_its_node_live_and_keeps_it(
    backend: Backend, cleo_home: CleoHome,
) -> None:
    """While a node works, its turn, tool and reply reach the conversation's stream addressed to
    the node's session; after the run, that session's saved history holds the same items."""
    definition = _workflow()
    definition["nodes"][0]["instructions"] = "Look first. [[tool]]"
    backend.call("save_workflow", definition=definition)
    task = _task(backend, cleo_home)
    stream = backend.stream_turn(task["id"], "/workflow wf-two-steps ship the export")
    # The planner's tool is shown running before the planner has finished.
    running = stream.wait_for(lambda event: event["type"] == "node-event"
                              and event["event"].get("item", {}).get("type") == "tool")
    planner = running["threadId"]
    opened = backend.call("load_thread", thread_id=planner, activate=False)
    assert opened["workflowSession"]["nodeId"] == "plan" and opened["status"] == "running"
    assert opened["activeRunId"] is None, "the run is the conversation's, not the node's"
    assert stream.result(timeout=120) is None

    live: dict[str, list[dict[str, Any]]] = {}
    for event in stream.events:
        if event["type"] == "node-event":
            live.setdefault(event["threadId"], []).append(event["event"])
    run = _items(backend.call("load_thread", thread_id=task["id"]), "workflow")[0]["run"]
    assert list(live) == [session["threadId"] for session in run["sessions"]]
    for session in run["sessions"]:
        events = live[session["threadId"]]
        assert events[0]["type"] == "turn-started"
        shown: dict[str, dict[str, Any]] = {}
        for event in events:
            shown[event["item"]["id"]] = event["item"]
        saved = {item["id"]: item for item in
                 backend.call("load_thread", thread_id=session["threadId"])["items"]}
        reply = [item for item in shown.values() if item["type"] == "message"
                 and item["role"] == "assistant"][-1]
        # The reply streamed live is the saved one: reopening shows it once, as it was shown.
        assert saved[reply["id"]]["content"] == reply["content"] == session["output"]
        told = saved[events[0]["item"]["id"]]
        assert (told["role"], told["content"]) == ("user", events[0]["item"]["content"])
    tools = [item for item in (event.get("item", {}) for event in live[planner])
             if item.get("type") == "tool"]
    assert [tool["status"] for tool in tools] == ["running", "done"]
    (kept,) = [item for item in backend.call("load_thread", thread_id=planner)["items"]
               if item["type"] == "tool"]
    # Shown live where its saved form sits, so a page read later merges with it in place.
    assert {key: kept[key] for key in ("id", "name", "status", "cursor", "order")} == {
        key: tools[-1][key] for key in ("id", "name", "status", "cursor", "order")}
    # Nothing a node said went into the conversation's own timeline.
    parent = backend.call("load_thread", thread_id=task["id"])
    assert not any(item["id"] in {event["item"]["id"] for events in live.values()
                                  for event in events} for item in parent["items"])


def test_create_workflow_hands_back_a_card(backend: Backend, cleo_home: CleoHome) -> None:
    task = _task(backend, cleo_home)
    request = "/create-workflow fix the editor losing new edits during a save"
    stream = backend.stream_turn(task["id"], request)
    assert stream.result(timeout=120) is None
    thread = backend.call("load_thread", thread_id=task["id"])
    (proposal,) = _items(thread, "workflow-proposal")
    definition = proposal["definition"]
    assert definition["origin"] == "drafted"
    # The scripted harness echoes the worked example from the authoring prompt.
    assert [node["role"] for node in definition["nodes"]] == ["Fixer", "Reviewer"]
    assert _items(thread, "message")[0]["content"] == request
    assert backend.call("get_workflow_library")["workflows"] == [], "saving is the user's"
    # What was handed back can be saved as it is.
    assert backend.call("save_workflow", definition=definition)["name"] == definition["name"]


def test_a_node_asks_for_approval_in_the_conversation_and_stops_with_it(
    backend: Backend, cleo_home: CleoHome,
) -> None:
    definition = _workflow()
    definition["nodes"][0]["instructions"] = "Run the check. [[permission]]"
    definition["nodes"][1]["instructions"] = "Keep going. [[slow]]"
    backend.call("save_workflow", definition=definition)
    task = _task(backend, cleo_home)
    stream = backend.stream_turn(task["id"], "/workflow wf-two-steps check it")
    request = stream.wait_for(lambda event: event["type"] == "approval-request")["request"]
    assert request["threadId"] == task["id"], "asked where the user is, not in the node's session"
    waiting = backend.call("load_thread", thread_id=task["id"], activate=False)
    assert [item["id"] for item in waiting["pendingApprovals"]] == [request["id"]]
    backend.call("resolve_approval", thread_id=task["id"], approval_id=request["id"],
                 decision="accept")
    # The second node never ends by itself: stopping the conversation's run stops the workflow.
    stream.wait_for(lambda event: event["type"] == "upsert-item"
                    and event["item"]["type"] == "workflow"
                    and len(event["item"]["run"]["sessions"]) == 2
                    and event["item"]["run"]["sessions"][1].get("threadId"))
    assert backend.call("cancel_run", thread_id=task["id"]) == {"cancelled": True}
    stream.finish()
    thread = backend.call("load_thread", thread_id=task["id"])
    (card,) = _items(thread, "workflow")
    run = card["run"]
    assert run["status"] == "cancelled"
    assert [session["status"] for session in run["sessions"]] == ["done", "cancelled"]
    assert "(permission: allow)" in run["sessions"][0]["output"]
    assert thread["pendingApprovals"] == []


def test_judge_returns_a_receipt_over_the_harness_stdio_connection(backend, cleo_home):
    definition = _workflow()
    definition["nodes"][1]["instructions"] = "Review the plan. [[workflow-review]]"
    definition["edges"].append({"id": "back", "from": "do", "to": "plan",
                                "loop": {"maxRounds": 2, "onExhausted": "stop"}})
    backend.call("save_workflow", definition=definition)
    task = _task(backend, cleo_home)
    stream = backend.stream_turn(task["id"], "/workflow wf-two-steps inspect the export")
    stream.finish()
    card, = _items(backend.call("load_thread", thread_id=task["id"]), "workflow")
    assert card["run"]["status"] == "completed"
    assert card["run"]["sessions"][-1]["verdict"] == "pass"
    assert "Reviewed via the node's MCP server." in card["run"]["result"]


def test_a_loop_goes_round_again_in_the_sessions_its_nodes_have(cleo_home: CleoHome) -> None:
    definition = _workflow()
    definition["nodes"][1]["instructions"] = "Review the plan. [[workflow-revise-once]]"
    definition["edges"].append({"id": "back", "from": "do", "to": "plan",
                                "loop": {"maxRounds": 2, "onExhausted": "stop"}})
    # Sessions that can be told apart, as a real agent's are, so a closed one can be loaded.
    backend = Backend(cleo_home, extra_env={"CHAR_ACP_UNIQUE_SESSIONS": "1"}).start()
    try:
        backend.call("save_workflow", definition=definition)
        task = _task(backend, cleo_home)
        backend.stream_turn(task["id"], "/workflow wf-two-steps inspect the export").finish()
        card, = _items(backend.call("load_thread", thread_id=task["id"]), "workflow")
        run = card["run"]
        assert (run["status"], run["rounds"]) == ("completed", {"back": 2})
        plan, judge, again, judged = run["sessions"]
        assert [(s["role"], s["round"], s.get("verdict")) for s in run["sessions"]] == [
            ("Planner", 1, None), ("Executor", 1, "revise"),
            ("Planner", 2, None), ("Executor", 2, "pass")]
        # The second round went on in the session of the first: one conversation per node.
        assert (again["threadId"], judged["threadId"]) == (plan["threadId"], judge["threadId"])
        nodes = [item for item in backend.call("load_workspace")["threads"]
                 if item.get("parentId") == task["id"]]
        assert sorted(item["title"] for item in nodes) == ["Executor", "Planner"]
        opened = backend.call("load_thread", thread_id=plan["threadId"])
        said = [item["content"] for item in _items(opened, "message") if item["role"] == "user"]
        assert said[0].startswith(NODE_CONTEXT) and "\n\nYou are the Planner." in said[0]
        assert "This is round 1 of 2." in said[0]
        assert said[1].startswith("This is round 2 of 2. Address what the review below asks for.")
        assert "Cover the empty export." in said[1] and "Task:" not in said[1].split("From ")[0]
    finally:
        backend.kill()
    # Each session was closed after its round and loaded again for the next, with the tools
    # of that round: the second verdict reached a receipt of its own.
    requests = read_jsonl(cleo_home.acp_log)
    loaded = [entry["session_id"] for entry in requests if entry["method"] == "session/load"]
    created = [entry for entry in requests if entry["method"] == "session/new"]
    assert len(loaded) == 2 and len(set(loaded)) == 2
    receipts = [args[args.index("--workflow-receipt") + 1] for entry in requests
                if entry["method"] in {"session/new", "session/load"}
                for args in (server.get("args", []) for server in entry["mcp_servers"])
                if "--workflow-receipt" in args]
    assert len(receipts) == len(set(receipts)) == 2, "one receipt per round of the judge"
    assert created, "the first round opened new sessions"


def test_human_review_survives_restart_and_approves_the_saved_inputs_once(cleo_home):
    definition = _workflow()
    definition["nodes"].append({"id": "review", "role": "Owner", "human": True,
                                "instructions": "Check the plan before implementation."})
    definition["edges"][1]["to"] = "review"
    definition["edges"].append({"id": "e3", "from": "review", "to": "do"})
    backend = Backend(cleo_home).start()
    try:
        backend.call("save_workflow", definition=definition)
        thread_id = _task(backend, cleo_home)["id"]
        backend.stream_turn(thread_id, "/workflow wf-two-steps ship").result()
        thread = backend.call("load_thread", thread_id=thread_id)
        card, = _items(thread, "workflow")
        run = card["run"]
        assert run["status"] == "waiting" and thread["activeRunId"] is None
        planner, = run["sessions"]
        review, = run["reviews"]
        assert review["inputs"] == [{"role": "Planner", "text": planner["output"]}]
        # Approval resumes the frozen graph even if the library has since changed.
        backend.call("remove_workflow", workflow_id=definition["id"])
    finally:
        backend.kill()

    backend = Backend(cleo_home).start()
    try:
        backend.call("load_workspace")
        opened = backend.call("load_thread", thread_id=thread_id)
        assert _items(opened, "workflow") == [card]
        command = f"/workflow @review {run['id']} {review['id']} approve ship\nonly on staging"
        backend.stream_turn(thread_id, command).result()
        finished = backend.call("load_thread", thread_id=thread_id)
        updated, = _items(finished, "workflow")
        assert updated["id"] == card["id"]
        result = updated["run"]
        assert result["status"] == "completed"
        assert result["reviews"][0]["decision"] == "approve"
        assert result["reviews"][0]["note"] == "ship\nonly on staging"
        assert result["sessions"][0] == planner and len(result["sessions"]) == 2
        assert "only on staging" in result["result"] and planner["output"] in result["result"]
        assert backend.call_error("stream_turn", thread_id=thread_id, prompt=command,
                                  attachments=None).name == "ValueError"
    finally:
        backend.kill()
