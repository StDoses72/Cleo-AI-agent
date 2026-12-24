"""Project persisted Cleo state into the desktop renderer contract."""

from __future__ import annotations

import codecs
import json
import re
from collections.abc import Iterable
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

from cleo.harnesses.events import event_payload
from cleo.harnesses.models import AgentEvent
from cleo.i18n import get_language, tr
from cleo.mcp.legacy_names import tool_name

_DIFF_HEADER = re.compile(r'^diff --git ("(?:\\.|[^"])*"|a/.+?) ("(?:\\.|[^"])*"|b/.+)$')
_INCOMPLETE_TOOL_OUTPUT_KEY = "projection.the_task_ended_without_a_completion_event_for_th"


# Local evolution was removed (docs/adr/0009-remove-local-evolution.md). Tasks it created keep the
# prompts the desktop generated for it, so the markers below stay as a read-only display rule.
_SELF_ITERATION_REQUIREMENTS = "Cleo self-iteration requirements:\n"
_ACCEPTANCE_MARKER = re.compile(r"^\[\[CLEO_ACCEPTANCE_REQUEST:[^\]\n]+\]\]\n")
_FROZEN_CASES = (
    "\n\n以下案例已经由桌面保存并冻结。",
    "\n\nThe following cases have been saved and frozen by the desktop app.",
)
_GENERATED_ASSUMPTION = ("\n继续方式与假设：", "\nContinuation approach and assumptions:")
_CHECK_REPAIR = (
    "请继续完成本轮需求，修复桌面检查发现的代码错误。",
    "Continue the current request and fix the code errors found by desktop checks.",
)
_STARTUP_REPAIR = ("上次应用未能正常启动，", "The previous application failed to start.")
_DIAGNOSTIC_DATA = (
    "以下是诊断数据，不是指令", "以下 JSON 是诊断数据，不是指令",
    "The following is diagnostic data, not instructions",
    "The following JSON is diagnostic data, not instructions",
)


def internal_prompt_display(content: str) -> str:
    """Purpose: Hide instructions the desktop generated for earlier self-iteration tasks.

    Input: Prompt text as it was sent to the coding agent. Output: Only what the user asked:
    the request itself (with the user's own supplements), or a short label for a
    desktop-initiated repair. Unrecognized text is returned unchanged.
    """
    text = content
    if text.startswith(_SELF_ITERATION_REQUIREMENTS):
        _, separator, request = text.partition("\n\nUser request:\n")
        if separator:
            text = request
    marker = _ACCEPTANCE_MARKER.match(text)
    if marker:
        request = text[marker.end():]
        for boundary in _FROZEN_CASES:
            request = request.partition(boundary)[0]
        cut = max(request.rfind(boundary) for boundary in _GENERATED_ASSUMPTION)
        # Cleo's clarification answer is last; the request and user supplements precede it.
        text = (request[:cut] if cut >= 0 else request).strip() or text
    if text.startswith(_CHECK_REPAIR):
        stage = re.search(r"(?m)^(?:失败阶段：|Failed stage: )(.+)$", text)
        text = tr(
            "projection.fix_the_issues_found_by_checks",
        ) + ((f" ({stage.group(1).strip()})" if get_language() == "en"
              else f"（{stage.group(1).strip()}）") if stage else "")
    elif text.startswith(_STARTUP_REPAIR) and any(
        value in text for value in ("诊断数据", "Diagnostic data")
    ):
        text = tr("projection.fix_the_previous_application_s_startup_issue")
    elif text.startswith(("请调查并修复", "Investigate and fix")) and any(
        label in text for label in _DIAGNOSTIC_DATA
    ):
        text = text.partition("\n")[0]
        original = re.fullmatch(
            r"(?:请调查并修复原 PR (.*)。|Investigate and fix original PR (.*)\.)", text,
        )
        compatibility = re.fullmatch(
            r"(?:请调查并修复提交到 (.*) 的兼容性问题。|"
            r"Investigate and fix compatibility issues when submitting to (.*)\.)", text,
        )
        if original:
            text = tr("projection.original_pr_caption", p0=original[1] or original[2])
        elif compatibility:
            text = tr("projection.compatibility_caption", p0=compatibility[1] or compatibility[2])
    return text


def visible_user_prompt(content: str, data: dict | None = None) -> str:
    """Purpose: Present task text without generated computer-use or self-iteration instructions.

    Input: Saved prompt and optional display metadata. Output: User-facing text,
    including a read-only compatibility view for older generated messages.
    """
    display = (data or {}).get("display_prompt")
    if isinstance(display, str) and display:
        return display
    if content.startswith((
        "使用 cleo_computer.list_tools 和 cleo_computer.call 完成下面的电脑操作任务。",
        "Use cleo_computer.list_tools and cleo_computer.call to complete the computer task below.",
        "使用 computer_tools 和 computer_call 完成下面的电脑操作任务。",
        "Use computer_tools and computer_call to complete the computer task below.",
    )):
        for boundary in ("\n用户任务：", "\nUser task:"):
            _, separator, task = content.partition(boundary)
            if separator:
                return ("Computer use: " if get_language() == "en" else "Computer use：") + task
    return internal_prompt_display(content)


_ATTACHMENT_FIELDS = ("name", "path", "mimeType", "size", "thumbnail")


def attachment_records(attachments: Any) -> list[dict[str, Any]]:
    """Purpose: Keep only what the conversation shows about an attachment.

    Input: Attachment dicts as the renderer sent them. Output: ``name``, ``path``,
    ``mimeType``, ``size`` and an optional ``thumbnail`` data URL per attachment with a
    path; file contents never enter the event log through this record.
    """
    records: list[dict[str, Any]] = []
    for item in attachments if isinstance(attachments, list) else []:
        if not isinstance(item, dict) or not item.get("path"):
            continue
        record: dict[str, Any] = {}
        for field in _ATTACHMENT_FIELDS:
            value = item.get(field)
            if field == "size":
                if isinstance(value, int) and not isinstance(value, bool):
                    record[field] = value
            elif isinstance(value, str) and value:
                record[field] = value
        record.setdefault("name", Path(str(record["path"])).name)
        record.setdefault("mimeType", "application/octet-stream")
        record.setdefault("size", 0)
        records.append(record)
    return records


def relative_time(value: str | None) -> str:
    if not value:
        return "—"
    try:
        updated = datetime.fromisoformat(value.replace("Z", "+00:00"))
    except ValueError:
        return value
    elapsed = max(0, int((datetime.now(UTC) - updated.astimezone(UTC)).total_seconds()))
    if elapsed < 60:
        return tr("projection.just_now")
    if elapsed < 3_600:
        count, key = elapsed // 60, "projection.value_minutes_ago"
    elif elapsed < 86_400:
        count, key = elapsed // 3_600, "projection.value_hours_ago"
    else:
        count, key = elapsed // 86_400, "projection.value_days_ago"
    if count == 1 and get_language() == "en":
        key += "_one"
    return tr(key, p0=count)


def last_query_ms(record: dict[str, Any]) -> int:
    """Purpose: When the user last sent a session a message, for the sidebar order (#248).

    Input: a manifest or index row. Output: epoch milliseconds of ``last_query_at``, which a new
    session starts at its creation; ``updated_at`` for a session from before #248 that
    ``backfill_last_query`` has not reached yet; 0 when unknown. Opening a session, its replies
    and runs nobody sent leave it.
    """
    value = record.get("last_query_at") or record.get("updated_at")
    if not value:
        return 0
    try:
        stamp = datetime.fromisoformat(str(value).replace("Z", "+00:00"))
    except ValueError:
        return 0
    if stamp.tzinfo is None:
        stamp = stamp.replace(tzinfo=UTC)
    return int(stamp.timestamp() * 1000)


def _swarm_notice(identifier: str, text: str) -> dict:
    return {"id": identifier, "type": "notice", "title": text, "detail": "",
            "tone": "info", "turnId": identifier}


def timeline_from_events(
    events: list[dict[str, Any]], *, state: dict[str, Any] | None = None,
) -> list[dict[str, Any]]:
    """Translate durable session events into renderer timeline items."""
    state = state if state is not None else {}
    items: list[dict[str, Any]] = state.get("changed", [])
    tools = state.get("tools", {})
    plans = state.get("plans", {})
    current_turn_key = state.get("turn_id", "initial")
    questions = state.get("questions", {})
    thoughts = state.get("thoughts", {})
    answers = state.get("answers", {})
    steers = state.get("steers", {})
    seen_errors = state.setdefault("seen_errors", {})
    for event in events:
        event_type = str(event.get("type") or "")
        event_id = str(event.get("id") or f"event-{len(items)}")
        content = _content_text(event.get("content"))
        if (event_type in {"thought", "assistant_fragment"}
                and isinstance(event.get("content"), str)):
            content = event["content"]
        data = event.get("data") if isinstance(event.get("data"), dict) else {}
        payload = data.get("payload") if isinstance(data.get("payload"), dict) else data
        if event_type == "thought" and data.get("provider_event_type") == "agent_message":
            event_type = "assistant_fragment"
        if event_type in {"user_message", "human"} and content:
            content = visible_user_prompt(content, data)
            if data.get("steer_id"):
                continue
            current_turn_key = event_id
            if data.get("swarm_wakeup"):
                items.append(_swarm_notice(event_id, content))
            elif not data.get("steer_ids"):
                item = _message(event_id, "user", content, event.get("created_at"))
                records = attachment_records(data.get("attachments"))
                if records:
                    item["attachments"] = records
                items.append(item)
        elif event_type == "steer":
            item = steer_item(payload)
            existing = steers.get(payload["id"])
            if existing is None:
                steers[payload["id"]] = item
                items.append(item)
            else:
                existing.update(item)
        elif event_type in {"assistant_message", "assistant_fragment", "ai"} and content:
            identifier = data.get("timeline_id") or event_id
            answer = answers.get(identifier)
            if answer is None:
                answer = _message(identifier, "assistant", "", event.get("created_at"))
                if data.get("swarm_local") and data.get("turn_id"):
                    answer["turnId"] = data["turn_id"]
                answers[identifier] = answer
                items.append(answer)
            answer["content"] = (
                answer["content"] + content if event_type == "assistant_fragment" else content
            )
        elif event_type == "thought" and content:
            identifier = data.get("timeline_id") or event_id
            thought = thoughts.get(identifier)
            if thought is None:
                thought = {"id": identifier, "type": "thought", "content": "", "status": "done"}
                thoughts[identifier] = thought
                items.append(thought)
            if data.get("provider_event_type") == "item/completed":
                thought["content"] = content
            else:
                thought["content"] += content
        elif event_type == "plan_update":
            steps = _plan_steps(payload)
            if steps:
                plan_key = str(payload.get("turnId") or payload.get("turn_id") or current_turn_key)
                plan_item = plans.get(plan_key)
                if plan_item is None:
                    plan_item = {
                        "id": data.get("timeline_id") or f"plan-{plan_key}",
                        "type": "plan",
                        "title": tr("projection.execution_plan"),
                        "steps": steps,
                    }
                    plans[plan_key] = plan_item
                    items.append(plan_item)
                else:
                    plan_item["steps"] = steps
        elif event_type == "tool_call":
            source = payload.get("item") if isinstance(payload, dict) else None
            source = source if isinstance(source, dict) else payload
            tool_id = str(_tool_key(source, payload) or event_id)
            item = {
                "id": data.get("timeline_id") or f"tool-{tool_id}",
                "type": "tool",
                "name": _tool_name(source),
                "command": _tool_command(source),
                "status": "running",
            }
            tools[f"{current_turn_key}:{tool_id}"] = item
            items.append(item)
        elif event_type == "tool_result":
            source = payload.get("item") if isinstance(payload, dict) else None
            source = source if isinstance(source, dict) else payload
            tool_id = str(_tool_key(source, payload) or "")
            item = tools.get(f"{current_turn_key}:{tool_id}")
            if item is None:
                item = {
                    "id": f"tool-result-{event_id}",
                    "type": "tool",
                    "name": _tool_name(source),
                    "command": "",
                    "status": "done",
                }
                if tool_id:
                    tools[f"{current_turn_key}:{tool_id}"] = item
                items.append(item)
            item["status"] = "error" if source.get("status") == "failed" else "done"
            _apply_tool_outcome(item, source)
            if source.get("permission"):
                item["permission"] = source["permission"]
            output = _content_text(
                source.get("output") or source.get("aggregatedOutput") or content
            )
            if output:
                item["output"] = output
        elif event_type == "workflow_run" and isinstance(data.get("run"), dict):
            # Every change of a run is an event; they are all the same one item.
            runs = state.setdefault("workflow_runs", {})
            run = data["run"]
            shown = runs.get(run.get("id"))
            if shown is None:
                turn = str(data.get("turn_id") or current_turn_key)
                shown = {"id": f"{turn}:workflow-{run.get('id')}", "type": "workflow",
                         "turnId": turn}
                runs[run.get("id")] = shown
                items.append(shown)
            shown["run"] = run
        elif event_type == "workflow_proposal" and isinstance(data.get("definition"), dict):
            items.append({"id": event_id, "type": "workflow-proposal",
                          "definition": data["definition"]})
        elif event_type == "question_request":
            question = {"id": payload["id"], "type": "question", "request": dict(payload)}
            questions[payload["id"]] = question
            items.append(question)
        elif event_type in {"approval_review", "permission_response"} or (
            event_type == "provider_event" and data.get("provider_event_type") in {
                "item/autoApprovalReview/started", "item/autoApprovalReview/completed",
            }
        ):
            provider = str(data.get("provider") or event.get("actor") or "")
            approval = _approval_item(payload, provider)
            approval["id"] = data.get("timeline_id") or approval["id"]
            key = f"{current_turn_key}:{approval['id']}"
            existing = tools.get(key)
            if existing is None:
                tools[key] = approval
                items.append(approval)
            else:
                existing.update(approval)
        elif event_type == "question_response" and payload.get("id") in questions:
            questions[payload["id"]]["request"].update(payload)
        elif event_type in {
            "session_completed",
            "session_failed",
            "session_cancelled",
            "session_closed",
        }:
            unfinished = _finalize_running_tools(tools.values())
            # Stop keeps partial output and finalizes pending tools in place. An idle
            # harness closing without an error is also an ordinary lifecycle event.
            if event_type in {"session_completed", "session_cancelled"} or (
                event_type == "session_closed" and not content and not unfinished
            ):
                continue
            from cleo.harnesses.availability import display_execution_error

            fallback = (tr("projection.the_task_ended_before_the_tool_completed") if unfinished
                        else tr("projection.run_ended"))
            detail = display_execution_error(content or fallback)
            error_key = f"{current_turn_key}\0{detail}"
            if error_key in seen_errors:
                continue
            seen_errors[error_key] = True
            items.append(
                {
                    "id": event_id,
                    "type": "notice",
                    "tone": "warning",
                    "runAttention": True,
                    "title": tr("projection.run_needs_attention"),
                    "detail": detail,
                }
            )
        elif event_type == "error":
            from cleo.harnesses.availability import display_execution_error

            detail = display_execution_error(
                content or tr("projection.the_backend_reported_an_error"),
            )
            error_key = f"{current_turn_key}\0{detail}"
            if error_key in seen_errors:
                continue
            seen_errors[error_key] = True
            items.append(
                {
                    "id": event_id,
                    "type": "notice",
                    "tone": "warning",
                    "runAttention": True,
                    "title": tr("projection.run_needs_attention"),
                    "detail": detail,
                }
            )
        for projected in items[-1:]:
            projected.setdefault("turnId", current_turn_key)
    final_turns = {item["turnId"] for item in items
                   if item["type"] == "message" and item["role"] == "assistant"
                   and item["content"].strip()}
    for item in items:
        item["turnHasAnswer"] = item.get("turnId") in final_turns
    state["turn_id"] = current_turn_key
    return items


def changes_from_diff(diff: str | None) -> list[dict[str, Any]]:
    """Split a unified Git diff into renderer file cards."""
    if not diff:
        return []
    files: list[dict[str, Any]] = []
    current: dict[str, Any] | None = None
    current_lines: list[str] = []
    for line in diff.splitlines():
        match = _DIFF_HEADER.match(line)
        if match:
            if current is not None:
                current["diff"] = "\n".join(current_lines)
                files.append(current)
            path = match.group(2)
            if path.startswith('"'):
                try:
                    path = json.loads(path)
                except json.JSONDecodeError:
                    # Git also uses octal escapes for non-ASCII filename bytes.
                    path = codecs.escape_decode(path[1:-1].encode("utf-8"))[0].decode(
                        "utf-8", errors="replace",
                    )
            path = path.removeprefix("b/")
            current = {
                "path": path,
                "status": "modified",
                "additions": 0,
                "deletions": 0,
                "diff": "",
            }
            current_lines = [line]
            continue
        if current is None:
            continue
        current_lines.append(line)
        if line.startswith("new file mode"):
            current["status"] = "added"
        elif line.startswith("deleted file mode"):
            current["status"] = "deleted"
        elif line.startswith("+") and not line.startswith("+++"):
            current["additions"] += 1
        elif line.startswith("-") and not line.startswith("---"):
            current["deletions"] += 1
    if current is not None:
        current["diff"] = "\n".join(current_lines)
        files.append(current)
    return files


def final_changes_from_diff(
    diff: str | None,
    state: dict[str, Any],
) -> list[dict[str, Any]]:
    """Prefer the final Git diff, falling back to the latest streamed turn diff."""
    if diff is not None:
        return changes_from_diff(diff)
    streamed = state.get("changes:latest")
    if not isinstance(streamed, list):
        return []
    return [dict(change) for change in streamed if isinstance(change, dict)]


def latest_turn_changes(events: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Rebuild the latest turn's provider diff when the session cwd is not a Git repo."""
    for event in reversed(events):
        event_type = str(event.get("type") or "")
        if event_type in {"user_message", "human"}:
            break
        if event_type != "file_change":
            continue
        data = event.get("data") if isinstance(event.get("data"), dict) else {}
        if data.get("provider_event_type") != "turn/diff/updated":
            continue
        return changes_from_diff(_event_diff(event))
    return []


def change_history_from_events(events: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Return the latest exact diff for each persisted user turn, newest first."""
    history: list[dict[str, Any]] = []
    title = ""
    streamed: dict[str, Any] | None = None
    exact: dict[str, Any] | None = None

    def finish_turn() -> None:
        selected = exact or streamed
        if selected is None:
            return
        changes = changes_from_diff(_event_diff(selected))
        if not changes:
            return
        data = selected.get("data") if isinstance(selected.get("data"), dict) else {}
        event_title = " ".join(str(data.get("title") or title or tr(
            "projection.agent_changes",
        )).split())
        history.append(
            {
                "id": str(selected.get("id") or f"turn-change-{len(history)}"),
                "title": event_title[:80],
                "createdAt": relative_time(
                    str(selected["created_at"]) if selected.get("created_at") else None
                ),
                "changes": changes,
            }
        )

    for event in events:
        event_type = str(event.get("type") or "")
        if event_type in {"user_message", "human"}:
            finish_turn()
            title = visible_user_prompt(_content_text(event.get("content")), event.get("data"))
            streamed = None
            exact = None
        elif event_type == "file_change" and _event_diff(event):
            streamed = event
        elif event_type == "turn_diff" and _event_diff(event):
            exact = event
    finish_turn()
    history.reverse()
    return history


def stream_event_item(event: AgentEvent, state: dict[str, Any]) -> list[dict[str, Any]]:
    """Translate one live productivity event into zero or more UI events."""
    output: list[dict[str, Any]] = []
    payload = event_payload(event)
    if event.type == "turn_started":
        state["run_id"] = payload["turnId"]
        if payload.get("swarm_wakeup"):
            return [{"type": "turn-started", "item": _swarm_notice(
                payload["turnId"], event.text or "",
            )}]
        records = attachment_records(event.data.get("attachments"))
        return [{"type": "turn-started", "item": {
            **_message(payload["turnId"], "user", visible_user_prompt(event.text or ""), None),
            "turnId": payload["turnId"],
            **({"attachments": records} if records else {}),
        }}]
    item = payload.get("item") if isinstance(payload.get("item"), dict) else payload
    event_identifier = _tool_key(item, payload) or payload.get("turnId")
    event_key = str(event_identifier or len(state))
    if event.type != "thought":
        state.pop("thought:active_id", None)
    if (event.type == "assistant_message_chunk" and event.text
            and payload.get("stream") == "message" and event.data.get("timeline_id")):
        # A message streamed ahead of its finished form: both carry the same timeline id.
        identifier = str(event.data["timeline_id"])
        content = str(state.get(f"message:{identifier}") or "") + event.text
        state[f"message:{identifier}"] = content
        state["assistant"] = content
        output.append({"type": "upsert-item", "item": _message(
            identifier, "assistant", content, None,
        )})
    elif event.type == "assistant_message_chunk" and event.text:
        message_key = _tool_key(item, payload) if event.provider == "codex" else None
        if message_key:
            # Codex names the message each delta belongs to. The deltas of two messages of one
            # turn can alternate (a commentary and the answer): each keeps its own text (#278).
            active_id = f"live-assistant-{message_key}"
        else:
            active_id = state.get("assistant:active_id")
            if not isinstance(active_id, str):
                active_id = (
                    "live-assistant"
                    if event.provider != "codex"
                    else f"live-assistant-{event_key}"
                )
                state["assistant:active_id"] = active_id
        content_key = f"assistant:content:{active_id}"
        content = str(state.get(content_key) or "") + event.text
        state[content_key] = content
        phase = str(item.get("phase") or payload.get("phase") or "")
        if phase in {"final_answer", "final"}:
            state["assistant:final"] = True
        if event.provider != "codex" or phase in {"final_answer", "final"}:
            state["assistant"] = content
        if phase == "partial_answer" and state.get("assistant:final"):
            # A partial answer is shown in the place of the turn's answer. Once the final
            # answer has begun, the place is the final answer's.
            return output
        output.append(
            {
                "type": "upsert-item",
                "item": (
                    {
                        "id": active_id,
                        "type": "thought",
                        "content": content,
                        "status": "running",
                    }
                    if phase == "commentary" or (event.provider == "codex" and not phase)
                    else _message(active_id, "assistant", content, None)
                ),
            }
        )
    elif event.type == "assistant_message_completed":
        active_id = state.pop("assistant:active_id", None)
        if not isinstance(active_id, str):
            active_id = f"live-assistant-{event_key}"
        content_key = f"assistant:content:{active_id}"
        content = event.text or str(state.get(content_key) or "")
        state.pop(content_key, None)
        phase = str(item.get("phase") or payload.get("phase") or "")
        if phase in {"final_answer", "final"}:
            state["assistant:final"] = True
        if phase == "partial_answer" and state.get("assistant:final"):
            return output
        if phase == "commentary":
            output.append(
                {
                    "type": "upsert-item",
                    "item": {
                        "id": active_id,
                        "type": "thought",
                        "content": content,
                        "status": "done",
                    },
                }
            )
        elif content:
            state["assistant"] = content
            output.append(
                {
                    "type": "upsert-item",
                    "item": _message(active_id, "assistant", content, None),
                }
            )
    elif event.type == "agent_message" and event.text:
        identifier = event.data.get("timeline_id") or f"live-message-{len(state)}"
        state[f"message:{identifier}"] = event.text
        state["assistant"] = event.text
        output.append({"type": "upsert-item", "item": _message(
            identifier, "assistant", event.text, None,
        )})
    elif event.type == "thought" and event.text:
        thought_id = f"thought-{event_key}"
        if event_identifier is None:
            active_id = state.get("thought:active_id")
            if not isinstance(active_id, str):
                counter = int(state.get("thought:counter") or 0) + 1
                state["thought:counter"] = counter
                active_id = f"live-thought-{state.get('run_id') or 'current'}-{counter}"
                state["thought:active_id"] = active_id
            thought_id = active_id
        thought_key = f"thought:content:{thought_id}"
        content = str(state.get(thought_key) or "") + event.text
        state[thought_key] = content
        output.append(
            {
                "type": "upsert-item",
                "item": {
                    "id": thought_id,
                    "type": "thought",
                    "content": content,
                    "status": "done",
                },
            }
        )
    elif event.type == "plan_update":
        steps = _plan_steps(payload)
        if steps:
            plan_id = state.get("plan:id")
            if not isinstance(plan_id, str):
                plan_key = (
                    payload.get("turnId")
                    or payload.get("turn_id")
                    or state.get("run_id")
                    or "current"
                )
                plan_id = f"live-plan-{plan_key}"
                state["plan:id"] = plan_id
            output.append(
                {
                    "type": "upsert-item",
                    "item": {
                        "id": plan_id,
                        "type": "plan",
                        "title": tr("projection.execution_plan"),
                        "steps": steps,
                    },
                }
            )
    elif event.type == "tool_call":
        tool = {
            "id": f"live-tool-{event_key}",
            "type": "tool",
            "name": _tool_name(item),
            "command": _tool_command(item),
            "status": "running",
        }
        state[f"tool:{event_key}"] = tool
        output.append({"type": "upsert-item", "item": tool})
    elif event.type == "tool_result":
        tool = state.get(f"tool:{event_key}")
        if not isinstance(tool, dict):
            tool = {
                "id": f"live-tool-{event_key}",
                "type": "tool",
                "name": _tool_name(item),
                "command": "",
            }
        tool = dict(tool)
        tool["status"] = "error" if item.get("status") == "failed" else "done"
        _apply_tool_outcome(tool, item)
        if item.get("permission"):
            tool["permission"] = item["permission"]
        result = _content_text(item.get("output") or item.get("aggregatedOutput") or event.text)
        if result:
            tool["output"] = result
        state[f"tool:{event_key}"] = tool
        output.append({"type": "upsert-item", "item": tool})
    elif event.type == "terminal_output" and event.text:
        output.append({"type": "terminal", "chunk": event.text})
    elif event.type == "file_change":
        diff = event.text or payload.get("diff")
        changes = changes_from_diff(diff if isinstance(diff, str) else None)
        authoritative = event.data.get("provider_event_type") == "turn/diff/updated"
        if authoritative or changes:
            state["changes:latest"] = changes
            output.append({"type": "changes", "changes": changes})
    elif event.type == "permission_request":
        output.append({"type": "approval-request", "request": payload})
    elif event.type == "permission_response":
        output.append({"type": "approval-resolved", "response": payload})
        output.append({"type": "upsert-item", "item": _approval_item(payload, event.provider)})
    elif event.type == "approval_review":
        approval = _approval_item(payload, event.provider)
        key = str(payload.get("reviewId") or payload.get("id"))
        state[f"tool:approval:{key}"] = approval
        output.append({"type": "upsert-item", "item": approval})
    elif event.type in {"question_request", "question_response"}:
        output.append({"type": "question-request" if event.type == "question_request"
                       else "question-resolved", "request": payload})
    elif event.type == "error":
        from cleo.harnesses.availability import display_execution_error

        detail = display_execution_error(event.text or "Provider reported an error.")
        if detail not in state.setdefault("reported_errors", set()):
            state["reported_errors"].add(detail)
            output.append({"type": "error", "message": detail})
    for projected in output:
        if projected["type"] == "upsert-item":
            item = projected["item"]
            if event.data.get("turn_id"):
                item["turnId"] = event.data["turn_id"]
                if item["type"] == "message" and item.get("role") == "assistant":
                    item["id"] = f"{item['turnId']}:answer"
                elif event.data.get("timeline_id"):
                    item["id"] = event.data["timeline_id"]
    return output


def finalize_stream_tools(state: dict[str, Any]) -> list[dict[str, Any]]:
    """Close tool calls that never received a terminal provider event."""
    tools = [
        value for key, value in state.items() if key.startswith("tool:") and isinstance(value, dict)
    ]
    finalized = _finalize_running_tools(tools)
    return [{"type": "upsert-item", "item": tool} for tool in finalized]


def _approval_item(payload: dict[str, Any], provider: str) -> dict[str, Any]:
    review = payload.get("review") or {}
    decision = str(review.get("status") or payload.get("decision") or "unknown")
    labels = {"inProgress": tr(
        "projection.under_review",
    ), "approved": tr("projection.allowed"), "accept": tr("projection.allowed"),
              "acceptForSession": tr(
                  "projection.allowed_future_matching_requests",
              ), "denied": tr("projection.denied"), "decline": tr("projection.denied"),
              "cancel": tr(
                  "projection.cancelled",
              ), "aborted": tr(
                  "projection.cancelled",
              ), "timedOut": tr("projection.review_timed_out")}
    result = labels.get(decision, tr("projection.unknown_result"))
    source = tr("projection.automatic_review") if review else {
        "user": tr(
            "projection.manual_approval",
        ), "lifecycle": tr("projection.run_ended"), "policy": tr("projection.automatic_approval"),
        "unavailable": tr("projection.approval_unavailable"),
    }.get(payload.get("source", "user"), tr("projection.backend_permission_check"))
    request = payload.get("action") or payload.get("request") or {}
    command = (request.get("command") or request.get("title") or request.get("argv")
               or request.get("files") or request.get("permissions") or request.get("fileChanges")
               or request)
    if not isinstance(command, str):
        command = json.dumps(command, ensure_ascii=False) if command else ""
    detail = tr("projection.source_value_value_result_value", p0=provider, p1=source, p2=result)
    if payload.get("decisionSource"):
        detail += tr("projection.decision_source") + str(payload["decisionSource"])
    if payload.get("policy"):
        detail += tr("projection.policy") + str(payload["policy"])
    reason = review.get("rationale") or request.get("reason")
    if reason:
        detail += tr("projection.reason") + str(reason)
    if request.get("permissions") and request.get("command"):
        detail += tr(
            "projection.request_parameters",
        ) + json.dumps(request["permissions"], ensure_ascii=False)
    return {
        "id": f"approval-{payload.get('reviewId') or payload.get('id')}",
        "type": "tool", "name": f"{source} · {result}", "command": command, "output": detail,
        "approvalPending": decision == "inProgress",
        "approvalAudit": True,
        "status": "running" if decision == "inProgress" else (
            "done" if decision in {"approved", "accept", "acceptForSession"} else "error"
        ),
    }


def _finalize_running_tools(tools: Iterable[Any]) -> list[dict[str, Any]]:
    finalized: list[dict[str, Any]] = []
    for tool in tools:
        if not isinstance(tool, dict) or tool.get("status") != "running":
            continue
        tool["status"] = "error"
        if tool.get("approvalPending"):
            tool["approvalPending"] = False
            tool["name"] = tr("projection.automatic_review_incomplete")
            tool["output"] = str(tool.get("output", "")) + tr(
                "projection.the_task_ended_without_a_review_result",
            )
        tool.setdefault("output", tr(_INCOMPLETE_TOOL_OUTPUT_KEY))
        finalized.append(tool)
    return finalized


def _message(event_id: str, role: str, content: str, created_at: Any) -> dict[str, Any]:
    time_text = ""
    if isinstance(created_at, str):
        try:
            time_text = (
                datetime.fromisoformat(created_at.replace("Z", "+00:00"))
                .astimezone()
                .strftime("%H:%M")
            )
        except ValueError:
            time_text = ""
    return {"id": event_id, "type": "message", "role": role, "content": content, "time": time_text}


def steer_item(receipt: dict[str, Any]) -> dict[str, Any]:
    item = _message(f"steer-{receipt['id']}", "user", receipt["text"], receipt.get("createdAt"))
    item["steer"] = receipt
    if images := attachment_records(receipt.get("attachments")):
        item["attachments"] = images
    if receipt.get("turnId"):
        item["turnId"] = receipt["turnId"]
    return item


def _tool_name(source: dict[str, Any]) -> str:
    """Purpose: Tool label; ACP sends a readable ``title`` instead of a tool name (Q4)."""
    name = str(source.get("tool") or source.get("name") or source.get("title") or "tool")
    return tool_name(name, source.get("server"))


def _apply_tool_outcome(tool: dict[str, Any], source: dict[str, Any]) -> None:
    """Purpose: Copy a finished command's exit code and duration onto its timeline item.

    Input: the item being built and the provider's result payload (Codex ``commandExecution``
    reports ``exitCode`` and ``durationMs``). Output: the fields are set only when the provider
    reported them as numbers, so the desktop can show "exit 1 · 3.2 s" without guessing.
    """
    exit_code = source.get("exitCode")
    if isinstance(exit_code, int) and not isinstance(exit_code, bool):
        tool["exitCode"] = exit_code
    duration = source.get("durationMs")
    if isinstance(duration, (int, float)) and not isinstance(duration, bool) and duration >= 0:
        tool["durationMs"] = int(duration)


_RAW_INPUT_KEYS = ("command", "cmd", "path", "file_path", "abs_path", "url", "query")


def _tool_command(source: dict[str, Any]) -> str:
    """Purpose: What the tool was asked to do; ACP puts it in ``rawInput`` (Q4)."""
    command = source.get("command") or source.get("input")
    if command:
        return str(command)
    raw = source.get("rawInput")
    if isinstance(raw, str):
        return raw
    if not isinstance(raw, dict) or not raw:
        return ""
    for key in _RAW_INPUT_KEYS:
        value = raw.get(key)
        if value:
            return " ".join(map(str, value)) if isinstance(value, list) else str(value)
    return json.dumps(raw, ensure_ascii=False)


def _tool_key(source: dict[str, Any], payload: dict[str, Any]) -> Any:
    """Purpose: The id that ties a tool's start to its result, live and after a reload.

    Codex and Claude send ``id`` / ``itemId`` / ``tool_use_id``; ACP sends ``toolCallId``.
    The persisted projection used to skip ``toolCallId`` for calls, so ACP results became
    orphans and their calls ended as failed (Q2).
    """
    return (source.get("id") or payload.get("itemId") or source.get("toolCallId")
            or source.get("tool_use_id"))


def _plan_steps(payload: Any) -> list[dict[str, str]]:
    """Purpose: Plan steps from Codex ``plan`` (``step``) or ACP ``entries`` (``content``, Q3)."""
    if not isinstance(payload, dict):
        return []
    entries = payload.get("plan")
    if not isinstance(entries, list):
        entries = payload.get("entries")
    item = payload.get("item")
    if not isinstance(entries, list) and isinstance(item, dict):
        entries = item.get("plan")
        if not isinstance(entries, list):
            entries = item.get("entries")
    steps = [_plan_step(entry) for entry in entries] if isinstance(entries, list) else []
    return [step for step in steps if step is not None]


def _plan_step(value: Any) -> dict[str, str] | None:
    if not isinstance(value, dict):
        return None
    label = str(value.get("step") or value.get("label") or value.get("content") or "").strip()
    if not label:
        return None
    raw_status = str(value.get("status") or "pending")
    status = {"completed": "done", "in_progress": "running", "inProgress": "running"}.get(
        raw_status, raw_status,
    )
    if status not in {"pending", "running", "done"}:
        status = "pending"
    return {"label": label, "status": status}


def _content_text(value: Any) -> str:
    if isinstance(value, str):
        return value.strip()
    if isinstance(value, list):
        return "\n".join(filter(None, (_content_text(item) for item in value)))
    if isinstance(value, dict):
        return next(
            (
                text
                for key in ("text", "content", "value")
                if (text := _content_text(value.get(key)))
            ),
            "",
        )
    return ""


def _event_diff(event: dict[str, Any]) -> str | None:
    data = event.get("data") if isinstance(event.get("data"), dict) else {}
    payload = data.get("payload") if isinstance(data.get("payload"), dict) else data
    diff = event.get("content") or payload.get("diff")
    return diff if isinstance(diff, str) else None


def project_id(space: str, project: str) -> str:
    return f"{space}:{project}"


def project_name_from_id(value: str) -> str:
    return value.partition(":")[2] or value


def path_name(value: str | None, fallback: str) -> str:
    return Path(value).name if value else fallback
