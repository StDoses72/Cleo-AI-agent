"""Thin desktop service reusing Cleo's existing runtime and persistence layers."""

from __future__ import annotations

import asyncio
import base64
import mimetypes
import os
import secrets
import sqlite3
import sys
from collections.abc import Awaitable, Callable
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Any

from cleo.desktop.agent_system import AgentSystem, CallableRuntime, SingleAgentSystem, TurnInput
from cleo.desktop.background_memory import BackgroundMemory
from cleo.desktop.chat_runtime import ChatRuntime
from cleo.desktop.configuration import (
    background_memory_settings,
    create_model_connection,
    read_background_memory_settings,
    read_model_settings,
    remove_model_connection,
    rename_model_connection,
    save_background_memory_settings,
    save_dream_settings,
    save_model_profile,
    select_chat_model,
)
from cleo.desktop.presenters import (
    backend_view,
    project_list,
    thread_view,
    ui_space,
    usage_view,
    visible_title,
    workspace_view,
)
from cleo.desktop.projection import (
    attachment_records,
    change_history_from_events,
    changes_from_diff,
    final_changes_from_diff,
    finalize_stream_tools,
    last_query_ms,
    latest_turn_changes,
    path_name,
    project_id,
    project_name_from_id,
    relative_time,
    stream_event_item,
    timeline_from_events,
)
from cleo.desktop.runs import RunSupervisor
from cleo.desktop.task_harnesses import task_providers
from cleo.desktop.timeline import TimelineIndex
from cleo.desktop.turn_hooks import (
    ComputerUseHook,
    SkillExpander,
    TurnHook,
    TurnRequest,
    WorkflowAuthor,
    timed_reply,
)
from cleo.desktop.workflow_runs import WorkflowRuns
from cleo.desktop.workflows import WorkflowLibrary
from cleo.harnesses.capabilities import Capability, capabilities_of
from cleo.harnesses.control import HarnessModel, SessionOptions
from cleo.harnesses.provider import SubmissionUncertainError, TurnRejectedError
from cleo.harnesses.service import SETTLED_DELIVERY_RECORDS, settled_tail
from cleo.i18n import tr, tr_all
from cleo.integrations.git import (
    create_git_checkpoint,
    discard_git_checkpoint,
    finalize_git_checkpoint,
    inspect_git_status,
    read_git_checkpoint_diff,
    read_git_diff,
    undo_git_checkpoint,
)
from cleo.memory.compaction import load_events
from cleo.memory.consolidation import finish_write, invalidate_rewound_pending, project_lock
from cleo.memory.dream_source import (
    generated_task,
    read_dream_source,
    register_dream_source,
    validate_dream_state,
)
from cleo.memory.overview import build_memory_overview
from cleo.memory.paths import MEMORY_SPACES, memory_state_path, project_directory, session_directory
from cleo.memory.state import (
    get_session_source,
    list_session_sources,
    mark_consolidation_failed,
    mark_consolidation_pending,
    mark_consolidation_skipped,
    mark_consolidation_started,
)
from cleo.runtime.usage import ContextWindowUsage
from cleo.sessions.rewind import REWIND_EVENT, active_events

Emit = Callable[[dict[str, Any]], Awaitable[None]]

MAX_CHAT_ATTACHMENT_BYTES = 50 * 1024 * 1024
MAX_CHAT_ATTACHMENT_COUNT = 20
# A single-writer harness session (Codex) idle this long after its last turn is released, so
# another client can resume it; leaving the Cleo window releases it at once (#210).
IDLE_RELEASE_SECONDS = 300
# Whether a finished undo checkpoint changed anything, by its commits: commits never change.
UNDO_CHANGES_KEPT = 512
_UNDO_CHANGES: dict[tuple[str, ...], bool] = {}


def input_echo(event: Any) -> bool:
    """Purpose: Whether a harness event only repeats the user's own message (Codex reports the
    turn's ``userMessage`` item like any other)."""
    from cleo.harnesses.events import event_payload

    if event.type == "user_message":
        return True
    payload = event_payload(event)
    item = payload.get("item") if isinstance(payload.get("item"), dict) else payload
    return item.get("type") == "userMessage"


def client_send_timing(timing: Any) -> dict[str, Any] | None:
    """Purpose: Check the window's timing of a send and add when the backend received it.

    Input: ``{"clickedAt", "requestedAt": epoch ms, "stages": {name: ms}}`` or None. Output:
    ``clickToRequestMs``, ``transitMs`` (window to backend, including IPC), ``leadMs`` (click to
    backend) and the stages, or None when absent or malformed. Both clocks are this machine's.
    """
    import time

    if not isinstance(timing, dict):
        return None
    clicked, requested = timing.get("clickedAt"), timing.get("requestedAt")
    if not all(isinstance(value, (int, float)) and not isinstance(value, bool)
               for value in (clicked, requested)) or requested < clicked:
        return None
    received = time.time() * 1000
    stages = timing.get("stages") if isinstance(timing.get("stages"), dict) else {}
    return {
        # When the backend took the request, on the clock the reply timing uses: the timing
        # starts later (after permissions and other preparation), and that time counts too.
        "entryPerf": time.perf_counter(),
        "clickToRequestMs": round(requested - clicked, 1),
        "transitMs": round(max(0.0, received - requested), 1),
        "leadMs": round(max(0.0, received - clicked), 1),
        "stages": {str(name)[:40]: round(float(value), 1) for name, value in
                   list(stages.items())[:8] if isinstance(value, (int, float))
                   and not isinstance(value, bool) and 0 <= value < 3_600_000},
    }

CHAT_COMMANDS = (
    "/help",
    "/computeruse",
    "/new",
    "/project",
    "/project move",
    "/sessions",
    "/resume",
    "/rename",
    "/attach",
    "/productivity",
    "/quit",
)

PRODUCTIVITY_COMMANDS = (
    "/help",
    "/computeruse",
    WorkflowAuthor.COMMAND,
    "/swarm",
    "/new",
    "/cwd",
    "/project",
    "/git",
    "/diff",
    "/model",
    "/effort",
    "/access",
    "/approval",
    "/cd",
    "/resume",
    "/resume-native",
    "/native",
    "/sessions",
    "/account",
    "/fork",
    "/rename",
    "/compact",
    "/archive",
    "/back",
    "/quit",
)


# Development tasks that bind no folder belong to the ``general`` project, like chat does.
# Harnesses still need a working directory, so Cleo keeps one out of sight beside its data.
GENERAL_PROJECT = "general"


def _create_default_dream_agent():
    """Import and construct DreamAgent outside the desktop event-loop thread."""
    from cleo.agents.dream import DreamAgent

    return DreamAgent()


class DesktopService:
    """Application-facing facade over SessionStore, Agent, and AgentAdapter."""

    # Hot reload (ConfigService); None keeps the old restart-to-apply behaviour.
    _config: Any | None = None

    def __init__(
        self,
        *,
        settings_model: Any | None = None,
        store: Any | None = None,
        runtime: Any | None = None,
        agent_factory: Callable[..., Any] | None = None,
        dream_agent_factory: Callable[[], Any] | None = None,
        adapter: Any | None = None,
        config: Any | None = None,
    ) -> None:
        if settings_model is None:
            from cleo.config.settings import settings as settings_model
        if store is None:
            from cleo.sessions.store import SessionStore

            store = SessionStore(settings_model.MEMORY_DIR, settings_model.SESSION_INDEX_PATH)
        if runtime is None:
            from cleo.runtime.state import Runtime

            runtime = Runtime()
        self.settings = settings_model
        self.store = store
        self.runtime = runtime
        self._agent_factory = agent_factory
        self._dream_agent_factory = dream_agent_factory
        self._adapter_instance = adapter
        self._workflow_runs = WorkflowRuns(self)
        # Account usage per harness: (time read, windows). A reading is reused for a minute.
        self._harness_usage: dict[str, tuple[float, list[dict[str, Any]]]] = {}
        # Conversations' logs as the usage report last cut them; made when it is first asked for.
        self._usage_reports: Any | None = None
        self._chat = ChatRuntime(
            store=store,
            new_agent=lambda manifest: self._new_agent(
                project=manifest["project"],
                space=manifest["space"],
                profile=self._chat_profile(manifest),
                project_path=self._manifest_project_path(manifest),
            ),
            attachment=lambda item: self._chat_attachment(item),
            sync=lambda agent, manifest, status: self._sync_chat(agent, manifest, status),
            usage=usage_view,
            config_version=lambda: (
                self._config.current_snapshot.version if self._config is not None else None
            ),
            max_attachments=MAX_CHAT_ATTACHMENT_COUNT,
        )
        from cleo.desktop.subscription_login import SubscriptionLogins

        self._subscription_logins = SubscriptionLogins()
        self._productivity_sessions: dict[str, Any] = {}
        # Harness sessions being opened, so a background prepare and a send share one open.
        self._session_openings: dict[str, asyncio.Future] = {}
        # Pending idle releases of single-writer harness sessions, by task (#210).
        self._release_timers: dict[str, asyncio.Task] = {}
        self._closed_for_release = False
        self._background: set[asyncio.Task] = set()
        self._harnesses_warmed = False
        self._last_query_backfilled = False
        self._runs = RunSupervisor()
        self._memory_operations = 0
        self._manual_memory_tasks: set[asyncio.Task] = set()
        self._memory_closed = False
        self._background_memory = BackgroundMemory(
            settings=self._background_memory_settings,
            sources=self._background_memory_sources,
            review=self._review_background_memory_source,
            busy=lambda: self._runs.any_running() or bool(self._memory_operations),
        )
        self._project_paths: dict[str, str] = {}
        self._config = config
        if config is not None:
            config.subscribe(self._settings_changed)

    async def get_ui_language(self) -> str:
        return self.runtime.ui_language

    async def set_ui_language(self, *, language: str) -> str:
        self.runtime.set_ui_language(language)
        return self.runtime.ui_language

    async def set_ui_theme(self, *, theme: str) -> str:
        self.runtime.set_ui_theme(theme)
        return self.runtime.ui_theme

    async def load_workspace(self) -> dict[str, Any]:
        self._workflow_runs.sweep()
        self._debug("load rows")
        # Last written to first (#248); running conversations are always among those listed.
        rows = sorted(
            self.store.list_sessions(),
            key=lambda row: (not self._runs.is_running(row["id"]), -last_query_ms(row)),
        )
        records: list[dict[str, Any]] = []
        # Loading the workspace is what a version switch waits for before it accepts the new program
        # (90 seconds, fixed in programs already installed), so nothing here may grow with the size
        # of the history: listed conversations never rebuild their index or read their whole log.
        previews: dict[str, dict[str, Any]] = {}
        for row in rows:
            if len(records) >= 100 and not self._runs.is_running(row["id"]):
                break
            try:
                manifest = self.store.load_manifest(str(row["id"]))
                if self._is_removed_project(manifest):
                    continue
                page = await asyncio.to_thread(
                    TimelineIndex(self.store, manifest).page, limit=1, rebuild=False)
            except (FileNotFoundError, OSError, ValueError):
                continue
            # An index waiting for its rebuild belongs to a large log: the conversation has content.
            if (manifest["space"] == "non_productivity" and not page["total"]
                    and not page.get("stale") and not self._runs.is_running(manifest["id"])):
                continue
            records.append(manifest)
            previews[manifest["id"]] = page
        manifests = records
        self._debug("load projects, threads and overview")
        selected = next((m["id"] for m in manifests if m["id"] == self.runtime.current_thread_id),
                        manifests[0]["id"] if manifests else None)
        # Each part waits on files and Git processes of its own: they are read side by side
        # (#162). Only the open conversation reads its Git diff and undo record.
        projects, threads, memory = await asyncio.gather(
            self._projects(manifests),
            asyncio.gather(*(
                self._thread(m) if m["id"] == selected
                else self._thread(m, include_history=False, preview=previews[m["id"]])
                for m in manifests
            )),
            self.load_memory(),
        )
        threads = list(threads)
        self._debug("load result")
        active_manifest = next(
            (
                manifest
                for manifest in manifests
                if manifest["id"] == self.runtime.current_thread_id
            ),
            manifests[0] if manifests else None,
        )
        # The first screen is ready; import the harness SDKs off the event loop for what follows.
        self._warm_harnesses()
        self._backfill_last_query()
        return workspace_view(
            projects=projects,
            threads=threads,
            memory=memory,
            runtime=self._runtime_profile(active_manifest),
            active=active_manifest,
            backend=backend_view(
                commands={
                    "chat": list(CHAT_COMMANDS),
                    "productivity": list(PRODUCTIVITY_COMMANDS),
                },
                recoverable_chat_backups=len(self._chat_backup_candidates()),
                hot_reload=self._config is not None,
                config_status=self._config.status() if self._config is not None else None,
            ),
        )

    async def load_memory(self) -> dict[str, Any]:
        """Refresh memory without reloading or activating any conversation."""
        def read():
            titles = {}

            def include(source):
                # Only active queue entries need a manifest. Completed history never
                # triggers extra I/O here. Keep a missing source available for dismissal.
                if source["status"] not in {"pending", "failed", "running"}:
                    return True
                try:
                    manifest = self.store.load_manifest(source["session_id"])
                except (OSError, ValueError):
                    return True
                if generated_task(manifest):
                    return False
                if (
                    manifest["space"] == source["space"]
                    and manifest["project"] == source["project"]
                    and manifest.get("title")
                ):
                    titles[source["session_id"]] = manifest["title"]
                return True

            overview = build_memory_overview(memory_root=self.settings.MEMORY_DIR,
                                             source_filter=include)
            for source in overview["review_sources"]:
                if source["session_id"] in titles:
                    source["title"] = titles[source["session_id"]]
            return overview

        overview = await asyncio.to_thread(read)
        timings, timing_error = await self._timing_summaries(kind="dream")
        for timing in timings:
            try:
                timing["title"] = self.store.load_manifest(timing["sessionId"]).get("title")
            except (FileNotFoundError, OSError, ValueError):
                pass
        overview["timings"] = timings
        overview["timingError"] = timing_error
        return {
            "memoryOverview": overview,
            "memories": [self._memory_entry(entry) for entry in overview["entries"]],
        }

    async def load_thread(self, *, thread_id: str, activate: bool = True) -> dict[str, Any]:
        """Reload one persisted thread and make it the active resume target."""
        manifest = self.store.load_manifest(thread_id)
        if activate:
            # Opening a conversation leaves its place in the sidebar (#248).
            self._activate(manifest)
        return await self._thread(manifest)

    async def load_task_usage(self, *, thread_id: str) -> dict[str, Any]:
        """Purpose: What a conversation's task has consumed so far.

        Input: the conversation. Output: the totals ``task-usage`` events carry during a run.
        The sum reads the conversation's whole event log and its subtasks', so it is asked for on
        its own: a conversation opens without waiting for it.
        """
        from cleo.runtime.task_usage import task_usage

        return await asyncio.to_thread(task_usage, self.store, thread_id)

    async def load_usage_report(self, *, days: int) -> dict[str, Any]:
        """Purpose: What every conversation consumed over a period and the one before it.

        Input: 7, 30 or 90 local calendar days ending today. Output: totals with the earlier
        period's, tokens per day and source, per-model rows and the largest tasks, summed from
        the task ledgers. Unknown usage and unknown prices stay unknown, never zero.
        Logs of conversations written to in that time are read, each once until it changes, so
        this is asked for on its own and never while the workspace loads.
        """
        from cleo.runtime.usage_report import UsageReportCache, usage_report

        if self._usage_reports is None:
            self._usage_reports = UsageReportCache()

        def chat_backend(manifest: dict[str, Any]) -> str | None:
            try:
                return self._chat_profile(manifest).backend
            except (ValueError, KeyError, AttributeError):
                return None

        def title(manifest: dict[str, Any]) -> str:
            return visible_title(manifest.get("title")) or tr(
                "presenters.new_chat" if manifest.get("space") == "non_productivity"
                else "presenters.new_task")

        return await asyncio.to_thread(
            usage_report, self.store, days=days, cache=self._usage_reports,
            provider_types={name: provider.type for name, provider
                            in task_providers(self.settings.productivity).items()},
            chat_backend=chat_backend, conversation_title=title,
        )

    async def load_timeline(self, *, thread_id: str, cursor: str | None = None,
                            direction: str = "latest", limit: int = 80,
                            position: int | None = None, lead: int = 0) -> dict:
        manifest = self.store.load_manifest(thread_id)
        if not self._runs.is_running(thread_id):
            from cleo.desktop.steering import recover_steers

            await recover_steers(
                self.store, manifest, is_active=lambda: self._runs.is_running(thread_id),
            )
        page = await asyncio.to_thread(TimelineIndex(self.store, manifest).page,
                                       cursor=cursor, direction=direction, limit=limit,
                                       position=position, lead=lead)
        timings, timing_error = await self._timing_summaries(
            session_id=thread_id, kind="reply",
            turn_ids=list({item.get("turnId") for item in page["items"] if item.get("turnId")}),
            limit=500,
        )
        by_turn = {timing["turnId"]: timing for timing in reversed(timings)}
        last_messages = await asyncio.to_thread(
            TimelineIndex(self.store, manifest).last_messages, list(by_turn),
        )
        for item in page["items"]:
            if item["id"] == last_messages.get(item.get("turnId")):
                item["timing"] = by_turn[item["turnId"]]
            if timing_error:
                item["timingError"] = timing_error
        pending = {q["id"] for q in await self.get_pending_questions(thread_id=thread_id)}
        for item in page["items"]:
            if item["type"] == "question":
                item["request"]["threadId"] = thread_id
                if item["request"]["status"] == "pending" and item["id"] not in pending:
                    item["request"]["status"] = "unavailable"
        return page

    async def _timing_summaries(self, **filters):
        import sqlite3

        from cleo.runtime.timing import TimingStore

        try:
            timings = await asyncio.to_thread(
                TimingStore(self.settings.MEMORY_DIR).summaries, **filters,
            )
            for timing in timings:
                if (timing["kind"] == "reply" and timing["status"] == "running"
                        and not self._runs.is_running(timing["sessionId"])):
                    timing["status"] = "unconfirmed"
            return timings, None
        except (OSError, sqlite3.Error) as error:
            self._debug(f"Timing read failed: {error}")
            return [], tr("service.timing_records_are_temporarily_unavailable")

    async def get_timing(self, *, timing_id: str) -> dict:
        from cleo.runtime.timing import TimingStore

        if not isinstance(timing_id, str) or len(timing_id) > 128:
            raise ValueError(tr("service.invalid_timing_record_id"))
        detail = await asyncio.to_thread(TimingStore(self.settings.MEMORY_DIR).detail, timing_id)
        for attempt in [detail, *detail["attempts"]]:
            if (attempt["kind"] == "reply" and attempt["status"] == "running"
                    and not self._runs.is_running(attempt["sessionId"])):
                attempt["status"] = "unconfirmed"
        if detail["status"] == "unconfirmed":
            for span in detail["spans"]:
                if span["status"] == "running":
                    span["status"] = "unconfirmed"
        return detail

    async def read_timeline_content(self, *, thread_id: str, item_id: str, field: str,
                                    offset: int = 0) -> dict:
        manifest = self.store.load_manifest(thread_id)
        return await asyncio.to_thread(TimelineIndex(self.store, manifest).content,
                                       item_id, field, offset)

    async def delete_thread(self, *, thread_id: str) -> dict[str, Any]:
        async with self._memory_operation():
            return await self._delete_thread(thread_id=thread_id)

    async def _delete_thread(self, *, thread_id: str) -> dict[str, Any]:
        """Delete one local thread after releasing any resident provider session."""
        manifest = self.store.load_manifest(thread_id)
        if self._runs.is_running(thread_id) or self._runs.is_switching(thread_id):
            raise ValueError(tr("service.a_thread_that_is_running_or_switching_harnesses"))

        was_active = self.runtime.current_thread_id == thread_id
        if manifest["space"] == "productivity" and thread_id in self._productivity_sessions:
            await self._adapter().close(thread_id)
            self._productivity_sessions.pop(thread_id, None)
        self._chat.forget(thread_id)
        checkpoint = manifest.get("undo_checkpoint")
        if isinstance(checkpoint, dict):
            try:
                await asyncio.to_thread(discard_git_checkpoint, checkpoint)
            except (OSError, RuntimeError, ValueError):
                # A stale private ref must not prevent deletion of the owning thread.
                pass
        self.store.delete_session(thread_id)
        self.runtime.forget_thread(thread_id, str(manifest["space"]))

        if was_active:
            candidates: list[dict[str, Any]] = []
            for row in self.store.list_sessions():
                try:
                    candidate = self.store.load_manifest(str(row["id"]))
                    if candidate["space"] == "non_productivity" and not self._has_chat_history(
                        self.store.read_events(str(candidate["id"]))
                    ):
                        continue
                except (FileNotFoundError, OSError, ValueError):
                    continue
                candidates.append(candidate)
            replacement = next(
                (
                    candidate
                    for candidate in candidates
                    if candidate["space"] == manifest["space"]
                    and candidate["project"] == manifest["project"]
                ),
                None,
            ) or next(
                (
                    candidate
                    for candidate in candidates
                    if candidate["space"] == manifest["space"]
                ),
                None,
            )
            if replacement is not None:
                self._activate(replacement)
        return await self.load_workspace()

    async def move_thread(self, *, thread_id: str, project_id_value: str) -> dict[str, Any]:
        """Purpose: Move an existing thread into another project of the same space.

        Input: Thread id and the target ``chat:<name>`` / ``productivity:<name>`` id.
        Output: The refreshed workspace; the thread keeps its id, title, events and
        attachment references and stays the active thread when it was active.
        """
        manifest = self.store.load_manifest(thread_id)
        if self._runs.is_running(thread_id) or self._runs.is_switching(thread_id):
            raise ValueError(tr("service.a_running_thread_cannot_move_to_another_project"))
        async with self._memory_operation():
            await self._move_thread(manifest, project_id_value, require_known=True)
        return await self.load_workspace()

    async def _move_thread(
        self, manifest: dict[str, Any], project_id_value: str, *, require_known: bool = False,
    ) -> dict[str, Any]:
        """Move one thread; callers decide whether a live run may do it (slash commands).

        ``require_known`` rejects a chat project without a registered directory; the
        legacy ``/project move <name>`` chat command still accepts one.
        """
        thread_id = str(manifest["id"])
        memory_space = str(manifest["space"])
        target = project_name_from_id(project_id_value).strip()
        if ":" in project_id_value and project_id(memory_space, target) != project_id_value:
            raise ValueError(tr("service.threads_move_only_within_their_own_space"))
        if not target:
            raise ValueError(tr("service.the_target_project_value_is_unavailable", p0=target))
        if target == manifest["project"]:
            return manifest
        target_path = self._target_project_path(memory_space, target)
        if (self.runtime.is_project_removed(memory_space, target)
                or (target_path is None and (require_known or memory_space == "productivity"))
                or (target_path is not None and not Path(target_path).is_dir())):
            raise ValueError(tr("service.the_target_project_value_is_unavailable", p0=target))
        # A harness handoff binds the native session to a context snapshot scoped to the
        # current project; resuming it under another project would fail before the harness
        # is even reached, so such a task is refused here with the reason.
        if memory_space == "productivity" and self._has_context_snapshot(thread_id):
            raise ValueError(tr("service.a_task_with_a_handoff_context_snapshot_cannot_move"))
        try:
            moved = self.store.move_session(thread_id, target)
        except ValueError as error:
            if "already been consolidated" in str(error):
                raise ValueError(
                    tr("service.a_consolidated_thread_cannot_move_projects"),
                ) from error
            raise
        # Later turns must run against the target project: a resident harness session
        # and a cached chat agent still point at the previous directory and memory.
        if memory_space == "productivity":
            if thread_id in self._productivity_sessions:
                await self._adapter().close(thread_id)
                self._productivity_sessions.pop(thread_id, None)
            # The undo checkpoint belongs to the previous repository; reverting it from the
            # new directory would compare the wrong trees, so it is discarded with the move.
            checkpoint = manifest.get("undo_checkpoint")
            if isinstance(checkpoint, dict):
                try:
                    await asyncio.to_thread(discard_git_checkpoint, checkpoint)
                except (OSError, RuntimeError, ValueError):
                    pass
            moved = self.store.update_manifest(
                thread_id, cwd=target_path, undo_checkpoint=None, undo_checkpoint_shared=False,
            )
        else:
            self._chat.forget(thread_id)
            if target_path is not None and manifest.get("cwd"):
                moved = self.store.update_manifest(thread_id, cwd=target_path)
        if self.runtime.current_thread_id == thread_id:
            self._activate(moved)
        return moved

    def _has_context_snapshot(self, thread_id: str) -> bool:
        """Whether a harness handoff bound this thread to a durable context snapshot."""
        for event in self.store.read_events(thread_id):
            payload = (event.get("data") or {}).get("payload") or {}
            if (event.get("actor") == "system" and isinstance(payload, dict)
                    and payload.get("context_version") == 1 and payload.get("snapshot_id")):
                return True
        return False

    def _target_project_path(self, memory_space: str, project: str) -> str | None:
        """The directory a thread moved into ``project`` runs in, when one is known."""
        path = self._project_paths.get(project_id(memory_space, project))
        if path is None:
            path = self.runtime.project_path(memory_space, project)
        if path is None:
            root_path = str(self.settings.active_directory_profile.root_path)
            if memory_space == "non_productivity" and project == "general":
                path = root_path
            elif memory_space == "productivity" and project == path_name(root_path, "workspace"):
                path = root_path
            elif memory_space == "productivity" and project == GENERAL_PROJECT:
                path = self._general_workspace()
        return path

    def _general_workspace(self) -> str:
        """Purpose: The working directory behind the general development project.

        Input: none. Output: An existing directory under the Cleo root. It is not registered
        as a user folder; the project list adds it as a managed entry without a visible path.
        """
        path = (
            Path(self.settings.active_directory_profile.root_path) / "workspaces" / GENERAL_PROJECT
        )
        path.mkdir(parents=True, exist_ok=True)
        self._project_paths[project_id("productivity", GENERAL_PROJECT)] = str(path)
        return str(path)

    async def add_project(self, *, space: str, project_path: str) -> dict[str, Any]:
        """Purpose: Register an existing directory as a workspace without starting a model.

        Input: UI space and a directory selected or created in the native folder dialog.
        Output: Refreshed workspace plus the canonical project ID for reliable UI selection.
        """
        memory_space = "non_productivity" if space == "chat" else "productivity"
        if space not in {"chat", "productivity"}:
            raise ValueError(tr("service.unsupported_project_space_value", p0=space))
        path = Path(project_path).expanduser().resolve()
        if not path.is_dir():
            raise ValueError(tr(
                "service.the_working_directory_does_not_exist_or_is_not_a",
                p0=path,
            ))
        name = path_name(str(path), "workspace") or "workspace"
        if memory_space == "productivity" and name == GENERAL_PROJECT:
            raise ValueError(
                tr("service.value_is_reserved_as_cleo_s_general_project_name", p0=GENERAL_PROJECT)
            )
        existing = self.runtime.project_path(memory_space, name)
        if existing is not None and os.path.normcase(existing) != os.path.normcase(str(path)):
            raise ValueError(tr(
                "service.a_project_named_value_already_maps_to_value",
                p0=name,
                p1=existing,
            ))
        self.runtime.register_project(memory_space, name, str(path))
        self._project_paths[project_id(memory_space, name)] = str(path)
        return {**await self.load_workspace(), "selectedProjectId": project_id(memory_space, name)}

    async def remove_project(self, *, project_id_value: str) -> dict[str, Any]:
        async with self._memory_operation():
            return await self._remove_project(project_id_value=project_id_value)

    async def _remove_project(self, *, project_id_value: str) -> dict[str, Any]:
        """Remove a project from navigation without deleting local data."""
        if project_id_value.startswith("chat:"):
            memory_space = "non_productivity"
            ui_space = "chat"
        elif project_id_value.startswith("productivity:"):
            memory_space = "productivity"
            ui_space = "productivity"
        else:
            raise ValueError(tr("service.invalid_project_id"))
        name = project_name_from_id(project_id_value)
        if name == GENERAL_PROJECT:
            raise ValueError(tr("service.the_default_general_project_cannot_be_removed"))
        manifests = []
        for row in self.store.list_sessions(space=memory_space):
            try:
                manifest = self.store.load_manifest(str(row["id"]))
            except (FileNotFoundError, OSError, ValueError):
                continue
            if not self._is_removed_project(manifest):
                manifests.append(manifest)
        visible_projects = [
            project
            for project in await self._projects(manifests)
            if project["space"] == ui_space
        ]
        if project_id_value not in {project["id"] for project in visible_projects}:
            raise ValueError(tr("service.project_not_found_value", p0=name))
        if len(visible_projects) <= 1:
            raise ValueError(tr("service.at_least_one_project_must_remain_open_another_wo"))
        for thread_id in self._runs.running_threads():
            try:
                manifest = self.store.load_manifest(thread_id)
            except (FileNotFoundError, OSError, ValueError):
                continue
            if manifest["space"] == memory_space and manifest["project"] == name:
                raise ValueError(tr("service.this_project_has_running_tasks_stop_them_first"))
        for manifest in manifests:
            if manifest["project"] != name:
                continue
            thread_id = str(manifest["id"])
            if memory_space == "productivity" and thread_id in self._productivity_sessions:
                await self._adapter().close(thread_id)
                self._productivity_sessions.pop(thread_id, None)
            self._chat.forget(thread_id)
        self.runtime.remove_project(memory_space, name)
        self._project_paths.pop(project_id_value, None)
        return await self.load_workspace()

    async def restore_chat_backups(self) -> dict[str, Any]:
        """Copy recoverable chat histories out of memory-reset backups."""
        existing_ids = {str(row["id"]) for row in self.store.list_sessions()}
        first_restored_id: str | None = None
        for candidate in self._chat_backup_candidates():
            source_id = candidate["source_id"]
            target_id = source_id
            if target_id in existing_ids:
                target_id = f"restored-{source_id}"
            if target_id in existing_ids:
                continue
            copied_events = [
                {
                    key: event[key]
                    for key in (
                        "type",
                        "actor",
                        "content",
                        "data",
                        "message",
                        "source_message_id",
                        "id",
                        "created_at",
                    )
                    if key in event
                }
                for event in candidate["events"]
                if event.get("type") != "session_created"
                and str(event.get("type") or "").strip()
                and str(event.get("actor") or "").strip()
            ]
            if not self._has_chat_history(copied_events):
                continue
            self.store.create_session(
                session_id=target_id,
                space="non_productivity",
                project=candidate["project"],
                provider="cleo",
                owner_type="user",
                cwd=str(self.settings.MEMORY_DIR.parent),
            )
            self.store.append_events(
                space="non_productivity",
                project=candidate["project"],
                session_id=target_id,
                events=copied_events,
                manifest_updates={
                    "status": "completed",
                    "tags": [f"restored-backup:{source_id}"],
                },
            )
            self.store.refresh_compact(target_id)
            existing_ids.add(target_id)
            if first_restored_id is None:
                first_restored_id = target_id

        if first_restored_id is not None:
            self._activate(self.store.load_manifest(first_restored_id))
        return await self.load_workspace()

    async def review_memory_source(
        self,
        *,
        space: str,
        project: str,
        session_id: str,
        action: str,
    ) -> dict[str, Any]:
        if self._memory_closed:
            raise ValueError("Memory consolidation is stopped for shutdown")
        task = asyncio.current_task()
        self._manual_memory_tasks.add(task)
        try:
            async with self._memory_operation():
                return await self._review_memory_source(
                    space=space, project=project, session_id=session_id, action=action,
                )
        finally:
            self._manual_memory_tasks.discard(task)

    @asynccontextmanager
    async def _memory_operation(self):
        """Yield only after background publication stops, and prevent another batch."""
        self._memory_operations += 1
        try:
            await self._background_memory.cancel()
            yield
        finally:
            self._memory_operations -= 1

    async def _review_memory_source(
        self, *, space: str, project: str, session_id: str, action: str,
    ) -> dict[str, Any]:
        """Resolve one source in the desktop memory review queue."""
        if action not in {"consolidate", "skip"}:
            raise ValueError(tr("service.unsupported_memory_action_value", p0=action))
        if action == "consolidate" and not self._background_memory_settings()["dreamEnabled"]:
            raise ValueError("Memory consolidation is disabled in settings")
        validate_dream_state(self.settings.MEMORY_DIR, space)
        state_path = memory_state_path(self.settings.MEMORY_DIR, space)
        source = get_session_source(space, project, session_id, path=state_path)
        if source is None:
            raise ValueError(tr("service.the_memory_source_awaiting_confirmation_does_not"))
        try:
            manifest = await asyncio.to_thread(self.store.load_manifest, session_id)
        except FileNotFoundError:
            manifest = {}  # An orphan can still be dismissed from the queue.
        if generated_task(manifest):
            raise ValueError(tr("service.the_memory_source_awaiting_confirmation_does_not"))
        if source.get("status") not in {"pending", "failed"}:
            raise ValueError(tr("service.this_memory_source_was_already_processed_refresh"))

        if action == "skip":
            reason = tr("service.the_user_ignored_this_source_in_the_desktop_conf")
            mark_consolidation_skipped(
                space,
                project,
                session_id,
                str(source["source_hash"]),
                reason=reason,
                review_result={"provider": "manual", "decision": "skip", "reason": reason},
                path=state_path,
            )
        else:
            mark_consolidation_started(
                space,
                project,
                session_id,
                str(source["source_hash"]),
                phase="initializing",
                path=state_path,
            )
            try:
                factory = self._dream_agent_factory or _create_default_dream_agent
                dream_agent = await asyncio.to_thread(factory)
                if not self._background_memory_settings()["dreamEnabled"]:
                    raise asyncio.CancelledError
                await dream_agent.invoke(
                    space=space, project=project, session_id=session_id, force=True,
                )
            except asyncio.CancelledError:
                current = get_session_source(space, project, session_id, path=state_path)
                if current and current["source_hash"] == source["source_hash"]:
                    initializing = (current["status"] == "running"
                                    and current.get("processing_phase") == "initializing")
                    cancelled = (current["status"] == "failed" and str(
                        current.get("last_error") or "",
                    ).startswith("Consolidation cancelled;"))
                    if initializing or cancelled:
                        mark_consolidation_pending(
                            space, project, session_id, source["source_hash"], path=state_path,
                        )
                raise
            except Exception as exc:
                current = get_session_source(space, project, session_id, path=state_path)
                if current is None or current.get("status") != "failed":
                    mark_consolidation_failed(
                        space,
                        project,
                        session_id,
                        str(source["source_hash"]),
                        str(exc),
                        path=state_path,
                    )
                raise

        return await self.load_workspace()

    async def get_background_memory_state(self) -> dict[str, Any]:
        return self._background_memory.state()

    async def get_memory_sources(self) -> dict[str, Any]:
        from cleo.memory.source_settings import read_source_settings
        from cleo.memory.sources import MemorySources
        path = Path(self.settings.PROFILE_DIR).with_name("memory-sources.json")
        return {"settings": read_source_settings(path),
                **await asyncio.to_thread(
                    MemorySources(self.settings.MEMORY_DIR, path).list_memory_sources)}

    async def save_memory_sources(self, *, settings: dict[str, Any]) -> dict[str, Any]:
        from cleo.memory.source_settings import save_source_settings
        path = Path(self.settings.PROFILE_DIR).with_name("memory-sources.json")
        save_source_settings(path, settings)
        return await self.get_memory_sources()

    async def _cancel_manual_memory(self) -> None:
        tasks = [task for task in self._manual_memory_tasks
                 if task is not asyncio.current_task() and not task.done()]
        for task in tasks:
            if not task.cancelling():
                task.cancel()
        if tasks:
            await asyncio.shield(asyncio.gather(*tasks, return_exceptions=True))

    def _background_memory_settings(self) -> dict[str, Any]:
        if self._config is not None:
            return background_memory_settings(self._config.snapshot.settings.active_profiles)
        return read_background_memory_settings(self.settings.PROFILE_DIR)

    async def save_background_memory_settings(
        self, *, enabled: bool, intervalMinutes: int | None = None,
        pendingThreshold: int | None = None,
    ) -> dict[str, Any]:
        self._reloaded(save_background_memory_settings(
            self.settings.PROFILE_DIR, enabled, intervalMinutes, pendingThreshold,
        ))
        if not enabled:
            await self._background_memory.cancel()
        self._background_memory.reset_schedule()
        return self._background_memory.state()

    async def run_background_memory_review(self) -> dict[str, Any]:
        self._background_memory.start_if_due()
        return self._background_memory.state()

    async def cancel_background_memory_review(self) -> dict[str, Any]:
        await self._background_memory.cancel()
        return self._background_memory.state()

    def _background_memory_sources(self) -> list[dict[str, Any]]:
        sources = []
        for space in MEMORY_SPACES:
            for source in list_session_sources(
                space, path=memory_state_path(self.settings.MEMORY_DIR, space),
            ):
                if not BackgroundMemory.retryable(source):
                    continue
                try:
                    manifest = self.store.load_manifest(source["session_id"])
                except (OSError, ValueError):
                    continue
                if (manifest.get("owner_type") == "user"
                        and not generated_task(manifest)
                        and (manifest["space"], manifest["project"]) == (space, source["project"])
                        and not self._is_removed_project(manifest)):
                    sources.append(source)
        return sorted(sources, key=lambda source: source.get("last_updated_at") or "")

    async def _review_background_memory_source(
        self, source: dict[str, Any],
    ) -> dict[str, Any] | None:
        space, project, session_id = source["space"], source["project"], source["session_id"]
        state_path = memory_state_path(self.settings.MEMORY_DIR, space)
        before = get_session_source(space, project, session_id, path=state_path)
        failures_before = int((before or {}).get("failure_count") or 0)
        try:
            manifest = self.store.load_manifest(session_id)
            if (manifest.get("owner_type") != "user" or self._is_removed_project(manifest)
                    or generated_task(manifest)):
                return
            factory = self._dream_agent_factory or _create_default_dream_agent
            agent = await asyncio.to_thread(factory)
            # A foreground turn may have started while the model was being constructed.
            settings = self._background_memory_settings()
            if (self._runs.any_running() or self._memory_operations
                    or not settings["enabled"] or not settings["dreamEnabled"]):
                raise asyncio.CancelledError
            return await agent.invoke(
                space=space, project=project, session_id=session_id, force=False,
            )
        except asyncio.CancelledError:
            current = get_session_source(space, project, session_id, path=state_path)
            # A task cancelled while waiting for the project lock does not own a
            # live worker's running state. DreamAgent records its own cancellation.
            cancelled = str((current or {}).get("last_error") or "").startswith(
                "Consolidation cancelled;",
            )
            if (current and current["source_hash"] == source["source_hash"]
                    and current["status"] == "failed" and cancelled):
                mark_consolidation_pending(
                    space, project, session_id, source["source_hash"], path=state_path,
                )
            raise
        except Exception as error:
            current = get_session_source(space, project, session_id, path=state_path)
            # DreamAgent records a failure once it owns the source. A failure before that
            # (model construction, pre-run checks) still spends one automatic attempt, even
            # when the source was already failed by an earlier attempt.
            recorded = (current is not None
                        and int(current.get("failure_count") or 0) != failures_before)
            if current and current["source_hash"] == source["source_hash"] and not recorded:
                mark_consolidation_failed(
                    space, project, session_id, source["source_hash"], str(error),
                    path=state_path,
                )
            raise

    async def get_memory_review_details(
        self,
        *,
        space: str,
        project: str,
        session_id: str,
    ) -> dict[str, Any]:
        """Purpose: Preview the same current evidence snapshot used by DreamAgent.
        Input: Source identity. Output: Redacted records with bounded tool excerpts and original
        source references, without cache/state writes.
        """
        source = get_session_source(
            space,
            project,
            session_id,
            path=memory_state_path(self.settings.MEMORY_DIR, space),
        )
        if source is None or source.get("status") not in {"pending", "failed"}:
            raise ValueError(tr("service.the_memory_source_does_not_exist_or_was_already"))
        from cleo.memory.dream_projection import project_events

        _, raw_events, _ = await asyncio.to_thread(
            read_dream_source, self.store, space, project, session_id,
        )
        records = await asyncio.to_thread(project_events, raw_events)
        events = []
        represented_event_ids: set[str] = set()
        for record in records:
            if record.kind.startswith("session_"):
                continue
            represented_event_ids.update(record.event_ids)
            kind = {"user_message": "human", "assistant_message": "ai"}.get(
                record.kind, record.kind,
            )
            message = record.body.get("message") or {}
            message_data = message.get("data") or message
            content = (
                record.body.get("content", message_data.get("content"))
                if kind in {"human", "ai"} else record.body
            )
            events.append(
                {
                    "id": record.event_ids[0],
                    "type": kind,
                    "content": content,
                    "created_at": record.created_at,
                    "metadata": {
                        "from_seq": record.seq, "to_seq": record.end_seq,
                        "method": record.method,
                        "source_path": str(session_directory(
                            self.settings.MEMORY_DIR, space, project, session_id,
                        ) / "events.jsonl"),
                        "event_ids": record.event_ids,
                    },
                }
            )
        omitted_events = [
            {
                "id": str(event.get("id") or ""),
                "seq": int(event.get("seq", 0)),
                "type": str(event.get("type") or "unknown"),
                "actor": str(event.get("actor") or "unknown"),
                "created_at": event.get("created_at"),
            }
            for event in raw_events
            if str(event.get("id") or "") not in represented_event_ids
        ]
        return {
            "id": f"{space}:{project}:{session_id}",
            "source_version": int(source.get("source_version", 0)),
            "event_count": len(raw_events),
            "events": events,
            "omitted_events": omitted_events,
        }

    async def create_thread(
        self,
        *,
        space: str,
        project_id_value: str,
        provider: str | None = None,
        model: str | None = None,
        effort: str | None = None,
        profile_id: str | None = None,
        service_tier: str | None = None,
        project_path: str | None = None,
        routing_mode: str | None = None,
        access: str | None = None,
        approval: str | None = None,
    ) -> dict[str, Any]:
        """Purpose: Create a thread; a development task may start with chosen permissions.

        Input: Space, project, optional runtime choices and, for development tasks, the
        ``access`` / ``approval`` preset picked in the draft. Output: The thread view. The
        permissions are validated against the provider type before any session is created,
        then applied to the new session like a runtime update would.
        """
        if routing_mode is not None:
            self._validate_routing_mode(routing_mode)
        memory_space = "non_productivity" if space == "chat" else "productivity"
        if space not in {"chat", "productivity"}:
            raise ValueError(tr("service.unsupported_project_space_value", p0=space))
        permissions = {
            key: value for key, value in (("access", access), ("approval", approval))
            if value is not None
        }
        if permissions and space != "productivity":
            raise ValueError(tr("service.only_development_tasks_can_choose_permissions_in"))
        project = project_name_from_id(project_id_value)
        selected_path: str | None = None
        if project_path is not None and not (
            memory_space == "productivity" and project == GENERAL_PROJECT
        ):
            path = Path(project_path).expanduser().resolve()
            if not path.is_dir():
                raise ValueError(tr(
                    "service.the_working_directory_does_not_exist_or_is_not_a",
                    p0=path,
                ))
            selected_path = str(path)
            project = project or path_name(selected_path, "workspace")
            project_id_value = project_id(memory_space, project)
            self.runtime.register_project(memory_space, project, selected_path)
            self._project_paths[project_id_value] = selected_path
        if space == "chat":
            root_path = str(self.settings.active_directory_profile.root_path)
            project_path = self._project_paths.get(project_id_value)
            if project_path is None:
                project_path = self.runtime.project_path("non_productivity", project)
            if project_path is None and project == "general":
                project_path = root_path
            if project_path is None:
                raise ValueError(tr(
                    "service.project_value_has_no_valid_working_directory_ope",
                    p0=project,
                ))
            if not Path(project_path).is_dir():
                raise ValueError(tr(
                    "service.the_working_directory_does_not_exist_or_is_not_a",
                    p0=project_path,
                ))
            selected_profile = profile_id or self._active_agent_profile_id()
            selected = self._agent_profile(selected_profile)
            thread_id = f"cleo_{secrets.token_hex(6)}"
            manifest = self.store.create_session(
                session_id=thread_id,
                space="non_productivity",
                project=project or "general",
                provider="cleo",
                owner_type="user",
                cwd=project_path,
            )
            from cleo.agents.profiles import profile_snapshot
            manifest = self.store.update_manifest(
                thread_id,
                runtime_options={
                    "agent_profile": selected_profile, "chat_profile": profile_snapshot(selected),
                },
            )
        else:
            adapter = self._adapter()
            provider_name, project_path, provider_settings, selected_model, launch = (
                self._task_launch(project_id_value, project, provider, model, effort,
                                  service_tier, permissions))
            if provider_name not in self.settings.productivity.providers:
                from cleo.config.settings import HARNESSES_CONFIG_PATH
                from cleo.desktop.task_harnesses import register_task_provider

                register_task_provider(
                    HARNESSES_CONFIG_PATH,
                    provider_name,
                    provider_settings,
                )
                self.settings.productivity.providers[provider_name] = provider_settings
            session = await adapter.create_session(
                provider_name,
                project_path=project_path,
                model=selected_model,
                project=project or path_name(project_path, "general"),
                **({"options": SessionOptions(model=selected_model, **launch)}
                   if launch else {}),
            )
            await self._adopt_productivity_session(
                session, effort=effort, service_tier=service_tier,
            )
            manifest = self.store.load_manifest(session.id)
        if routing_mode is not None:
            manifest = self.store.update_manifest(
                manifest["id"], runtime_options={
                    **(manifest.get("runtime_options") or {}), "routing_mode": routing_mode,
                },
            )
        if memory_space == "productivity":
            if permissions and self._routing_permission_setting(manifest) == "inherit":
                await self._update_runtime(thread_id=manifest["id"], update=permissions)
            await self._apply_routing_permissions(self.store.load_manifest(manifest["id"]))
            manifest = self.store.load_manifest(manifest["id"])
        self._activate(manifest)
        return await self._thread(manifest)

    def _task_launch(self, project_id_value, project, provider, model, effort, service_tier,
                     permissions, *, folder=None):
        """Purpose: Resolve where and how a new development task's session opens.

        Input: The draft's project and runtime choices. Output: provider name, folder, provider
        settings, model and launch options. ``create_thread`` and ``prepare_draft`` share it, so
        a session opened ahead is opened with exactly what creating the task would use.
        ``folder`` is a folder chosen in the draft, which creating the task binds to the project.
        """
        adapter = self._adapter()
        provider_name = provider or self.settings.productivity.default_provider
        root_path = str(self.settings.active_directory_profile.root_path)
        root_name = path_name(root_path, "workspace")
        project_path = folder or self._project_paths.get(project_id_value)
        if project_path is None:
            project_path = self.runtime.project_path("productivity", project)
        if project_path is None and project == root_name:
            project_path = root_path
        if project_path is None and project == GENERAL_PROJECT:
            # No folder bound: the managed general directory, never a user folder.
            project_path = self._general_workspace()
        if project_path is None:
            raise ValueError(tr(
                "service.project_value_has_no_valid_working_directory_ope",
                p0=project,
            ))
        if not Path(project_path).is_dir():
            raise ValueError(tr(
                "service.the_working_directory_does_not_exist_or_is_not_a",
                p0=project_path,
            ))
        provider_settings = self._productivity_provider(provider_name)
        if not provider_settings.enabled or provider_name not in adapter.providers:
            raise ValueError(tr(
                "service.harness_value_is_disabled_or_unavailable",
                p0=repr(provider_name),
            ))
        if service_tier is not None:
            self._validate_service_tier(
                self._capabilities(provider_settings.type), service_tier,
            )
        if permissions:
            from cleo.desktop.runtime_permissions import validate_permissions

            validate_permissions(provider_settings.type, permissions)
        selected_model = model or provider_settings.model
        # The session opens with the options applied right after, so a harness that fixes
        # them at launch (Claude's effort, Codex's approval tools) is not opened twice.
        launch = {
            **({"effort": effort} if effort is not None else {}),
            **({"sandbox": str(permissions["access"])} if permissions
               and permissions.get("access") else {}),
            **({"approval_mode": str(permissions["approval"])} if permissions
               and permissions.get("approval") else {}),
        }
        return provider_name, project_path, provider_settings, selected_model, launch

    async def prepare_draft(
        self,
        *,
        project_id_value: str,
        provider: str | None = None,
        model: str | None = None,
        effort: str | None = None,
        service_tier: str | None = None,
        project_path: str | None = None,
        access: str | None = None,
        approval: str | None = None,
    ) -> dict[str, bool]:
        """Purpose: Open the session a new development task would start with, while it is
        still a draft, so sending it does not wait for the harness and its tools (#183).

        Input: The arguments ``create_thread`` will receive for it. Output: ``preparing``
        is True once a session was opened for it. Nothing is created or registered: no
        task, no project; a draft never sent leaves no trace.
        """
        permissions = {
            key: value for key, value in (("access", access), ("approval", approval))
            if value is not None
        }
        project = project_name_from_id(project_id_value)
        folder = None
        if project_path is not None and project != GENERAL_PROJECT:
            path = Path(project_path).expanduser().resolve()
            if not path.is_dir():
                return {"preparing": False}
            folder = str(path)
            project = project or path_name(folder, "workspace")
            project_id_value = project_id("productivity", project)
        provider_name, folder, provider_settings, selected_model, launch = self._task_launch(
            project_id_value, project, provider, model, effort, service_tier, permissions,
            folder=folder)
        if provider_name not in self.settings.productivity.providers:
            return {"preparing": False}  # Its first task registers it; nothing to open ahead.
        await self._adapter().prepare_session(
            provider_name,
            project_path=folder,
            model=selected_model,
            **({"options": SessionOptions(model=selected_model, **launch)} if launch else {}),
        )
        return {"preparing": True}

    async def stream_turn(
        self,
        *,
        thread_id: str,
        prompt: str,
        attachments: list[dict[str, Any]] | None,
        emit: Emit,
        run_id: str | None = None,
        timing: dict[str, Any] | None = None,
    ) -> None:
        """Purpose: Run one turn against the configuration snapshot it started with.

        Input: Thread, prompt, attachments, event sink, optional run id and the client's
        ``timing`` of this send (#183): ``clickedAt`` and ``requestedAt`` (epoch ms, when the
        user pressed send and when the request left the window) and ``stages`` (ms the window
        spent first, such as creating the task). Output: None; events are emitted. Reloads
        during the turn apply to the next one.
        """
        client_timing = client_send_timing(timing)
        if self._config is None:
            return await self._stream_turn(thread_id=thread_id, prompt=prompt,
                                           attachments=attachments, emit=emit, run_id=run_id,
                                           client_timing=client_timing)
        with self._config.bind_run():
            return await self._stream_turn(thread_id=thread_id, prompt=prompt,
                                           attachments=attachments, emit=emit, run_id=run_id,
                                           client_timing=client_timing)

    async def _stream_turn(
        self,
        *,
        thread_id: str,
        prompt: str,
        attachments: list[dict[str, Any]] | None,
        emit: Emit,
        run_id: str | None = None,
        client_timing: dict[str, Any] | None = None,
    ) -> None:
        if run_id is not None and (not isinstance(run_id, str) or not run_id or len(run_id) > 128):
            raise ValueError(tr("service.invalid_run_id"))
        if self._runs.is_switching(thread_id):
            raise ValueError(tr("service.harness_handoff_is_in_progress_wait_for_it_to_fi"))
        prompt = str(prompt).strip()
        task_prompt = prompt
        if not prompt:
            raise ValueError("prompt cannot be empty")
        manifest = self.store.load_manifest(thread_id)
        if manifest.get("workflow_session"):
            raise ValueError(tr("workflows.node_session_read_only"))
        # The reply to this command is read for the workflow it hands back.
        authoring = (manifest["space"] == "productivity"
                     and prompt.split(maxsplit=1)[0] == WorkflowAuthor.COMMAND)
        request = TurnRequest(manifest, prompt, emit)
        hooks = self._turn_hooks()
        for hook in hooks:
            hook.check(request)
        if self._runs.unfinished(thread_id) is not None:
            raise RuntimeError(tr("service.the_current_run_has_not_ended_wait_for_the_stop"))
        self._activate(manifest)
        for hook in hooks:
            if not await hook.prepare(request):
                return
        prompt, display_prompt = request.prompt, request.display_prompt
        # Reading selected examples may yield while another turn starts.
        if self._runs.unfinished(thread_id) is not None:
            raise RuntimeError(tr("service.the_current_run_has_not_ended_wait_for_the_stop"))
        active_run_id = self._runs.start(thread_id, asyncio.current_task(), run_id)
        # Only an id the caller chose can be sent again; one made up here names no operation.
        (self._handoff_state("named").add if run_id else self._handoff_state("named").discard)(
            thread_id)
        steering = None
        try:
            await self._background_memory.cancel()
            if manifest["space"] == "productivity" and prompt.split(maxsplit=1)[0] == "/workflow":
                await self._note_query(thread_id, emit)
                await self._workflow_runs.turn(manifest, prompt, emit)
                return
            if manifest["space"] == "productivity" and prompt.split(maxsplit=1)[0] == "/swarm":
                from cleo.desktop.swarm_runs import swarm_turn

                await self._note_query(thread_id, emit)
                await swarm_turn(self, manifest, prompt, emit, active_run_id)
                return
            # Commands such as /rename only change the conversation; a skill or a workflow to
            # write was expanded into a message by the hooks above.
            if prompt.startswith("/"):
                await self._run_command(manifest, prompt, emit)
                return
            await self._note_query(thread_id, emit)
            from cleo.desktop.steering import SteeringRun

            async def deliver_native(text, native_turn_id):
                return await self._adapter().steer(thread_id, text, native_turn_id)

            steering = SteeringRun(
                self.store, manifest, active_run_id, self._steer_mode(manifest),
                emit, deliver_native,
            )
            self._runs.attach_steering(thread_id, steering)
            if manifest["space"] == "productivity":
                had_pending_permissions = bool(manifest.get("pending_runtime_permissions"))
                async with self._runtime_lock(thread_id):
                    await self._apply_pending_permissions(manifest)
                    manifest = self.store.load_manifest(thread_id)
                if had_pending_permissions:
                    await emit({"type": "runtime", "runtime": self._runtime_profile(manifest)})
            await self._apply_routing_permissions(manifest, run_id=active_run_id)
            manifest = self.store.load_manifest(thread_id)
            if self._routing_permission_setting(manifest) != "inherit":
                await emit({"type": "runtime", "runtime": self._runtime_profile(manifest)})
            await self._claim_workspace(manifest)
            terminal = None

            async def run_event(event):
                nonlocal terminal
                if event["type"] == "turn-started":
                    steering.bind_turn(event["item"]["id"])
                if event["type"] == "done":
                    if terminal is None or terminal["type"] != "error":
                        terminal = event
                    await steering.boundary_received()
                    return
                if event["type"] == "error":
                    terminal = event
                if (event["type"] == "upsert-item" and steering.batch
                    and event["item"].get("turnId") == steering.turn_id and (
                        event["item"]["type"] != "message"
                        or event["item"].get("role") == "assistant"
                    )
                ):
                    await steering.boundary_received()
                await emit(event)

            steer_ids = None
            while True:
                terminal = None
                system = self._agent_system(manifest)
                async with timed_reply(
                    self.settings.MEMORY_DIR, manifest, emit, run_event,
                    client=client_timing,
                ) as timed_event:
                    from cleo.routing.models import RoutingSettings, load_policy
                    from cleo.runtime.task_tracking import begin_task_turn
                    from cleo.runtime.task_usage import task_usage

                    profile_dir = getattr(self.settings, "PROFILE_DIR", None)
                    policy = (load_policy(Path(profile_dir).with_name("routing.json"))
                              if profile_dir else RoutingSettings())
                    try:
                        await begin_task_turn(
                            self.store, self.settings, self.store.load_manifest(thread_id),
                            task_prompt, policy,
                        )
                    finally:
                        if self.store.load_manifest(thread_id).get("usage_task_id"):
                            await emit({"type": "task-usage", "usage": await asyncio.to_thread(
                                task_usage, self.store, thread_id,
                            )})
                    from cleo.routing.approvals import watch_worker_approvals

                    async def routed_event(event):
                        """Purpose: Register approvals. Input: UI event. Output: Parent stream."""
                        if event["type"] == "approval-request":
                            self._runs.add_approval(thread_id, event["request"])
                        else:
                            self._runs.drop_approval(thread_id, event["response"]["id"])
                        await timed_event(event)

                    async with watch_worker_approvals(self.store, thread_id, routed_event):
                        await system.run_turn(TurnInput(
                            manifest, prompt, attachments or [],
                            steer_ids=steer_ids, display_prompt=display_prompt,
                        ), timed_event)
                if not terminal or terminal["type"] != "done" or steering.mode != "boundary":
                    break
                next_message = await steering.next_boundary()
                if next_message is None:
                    break
                prompt, steer_ids = next_message
                task_prompt = prompt
                display_prompt = None
                attachments = []
                client_timing = None
            await steering.close()
            if terminal and terminal["type"] == "done":
                if authoring:
                    await self._workflow_runs.propose(manifest, emit)
                await emit(terminal)
        except asyncio.CancelledError:
            status = "interrupted" if manifest["space"] == "non_productivity" else "cancelled"
            self.store.set_status(thread_id, status)
            await emit({"type": "error", "message": tr("service.the_current_run_was_cancelled")})
        finally:
            try:
                if steering is not None:
                    await steering.close()
            finally:
                self._runs.detach_steering(thread_id)
                async with self._runs.workspace_guard:
                    try:
                        latest = self.store.load_manifest(thread_id)
                        if latest.get("undo_checkpoint_shared") and latest.get("undo_checkpoint"):
                            await asyncio.to_thread(
                                discard_git_checkpoint, latest["undo_checkpoint"],
                            )
                            self.store.update_manifest(thread_id, undo_checkpoint=None)
                    except (OSError, RuntimeError, ValueError) as exc:
                        self._debug(f"Shared checkpoint cleanup failed for {thread_id}: {exc}")
                    finally:
                        if self.store.load_manifest(thread_id).get(
                            "routing_permission_run_id",
                        ) == active_run_id:
                            self.store.update_manifest(
                                thread_id, routing_permission_run_id=None,
                                routing_permission_preset=None,
                            )
                        self._runs.finish(thread_id)
                        if manifest["space"] == "productivity":
                            self._schedule_release(thread_id)

    def _turn_hooks(self) -> list[TurnHook]:
        """Purpose: The steps around every turn, in order (see ``turn_hooks``)."""
        return [
            ComputerUseHook(self._computer_command),
            WorkflowAuthor(lambda: [item["id"] for item in
                                    self._workflow_library().view()["harnesses"]], self.store),
            SkillExpander(self._local_skills),
        ]

    def _agent_system(self, manifest: dict[str, Any]) -> AgentSystem:
        """Purpose: The agent system that runs this session's turns.

        Input: Session manifest. Output: A ``SingleAgentSystem`` for now: the chat agent for
        chat sessions, the session's harness for development tasks. Sessions bound to another
        mode (a later version's multi-agent preset) run through their main agent.
        """
        return SingleAgentSystem({
            "non_productivity": self._chat,
            "productivity": CallableRuntime(self._stream_productivity),
        })

    def _steer_mode(self, manifest):
        if (manifest["space"] == "productivity"
                and Capability.NATIVE_STEER in self._session_capabilities(manifest)):
            return "native"
        return "boundary"

    async def steer_run(self, *, thread_id: str, run_id: str, request_id: str,
                        text: str, retry: bool = False) -> dict:
        from cleo.desktop.steering import (
            new_receipt,
            persist_receipt,
            receipt_view,
            validate_steer,
        )

        validate_steer(request_id, run_id, text)
        if not isinstance(retry, bool):
            raise ValueError(tr("service.invalid_retry_parameters"))
        text = text.strip()
        manifest = self.store.load_manifest(thread_id)
        steering = self._runs.steering_for(thread_id)
        existing = await asyncio.to_thread(TimelineIndex(self.store, manifest).steer, request_id)
        if existing:
            if existing["runId"] != run_id or existing["text"] != text:
                raise ValueError(tr("service.this_request_id_was_already_used_by_another_inst"))
            if steering is None or steering.run_id != run_id:
                if existing["status"] in {"queued", "sending"}:
                    sending = existing["status"] == "sending"
                    existing = await persist_receipt(
                        self.store, manifest, existing,
                        status="uncertain" if sending else "cancelled", retryable=False,
                        error=(tr("service.the_target_run_ended_receipt_is_unconfirmed") if sending
                               else tr("service.the_target_run_ended_the_instruction_was_not_del")),
                    )
                elif existing.get("retryable"):
                    existing = await persist_receipt(
                        self.store, manifest, existing, retryable=False,
                    )
        if self._runs.accepts_steer(thread_id, run_id, steering):
            if not existing:
                await asyncio.to_thread(self.store.mark_queried, thread_id)
            return await steering.submit(request_id, text, retry=retry)
        if existing:
            return await receipt_view(self.store, manifest, existing)
        receipt = new_receipt(manifest, request_id, run_id, text, self._steer_mode(manifest))
        receipt = await persist_receipt(
            self.store, manifest, receipt, status="failed", retryable=False,
            error=tr("service.the_target_run_ended_or_is_switching_providers_t"),
        )
        return await receipt_view(self.store, manifest, receipt)

    def _rewindable(self, manifest: dict[str, Any]) -> bool:
        if manifest["space"] != "productivity":
            return True
        return Capability.REWIND in self._session_capabilities(manifest)

    async def rewind_thread(self, *, thread_id: str, item_id: str) -> dict[str, Any]:
        """Purpose: Remove one earlier user message and everything after it before a resend.

        Input: Thread and the edited message's timeline ID. Output: Refreshed thread. The raw
        log keeps the removed turns behind a rewind marker; file changes are not reverted.
        """
        # Drain before taking the project lock: the worker needs that lock to exit.
        async with self._memory_operation():
            manifest = self.store.load_manifest(thread_id)
            async with project_lock(project_directory(
                self.settings.MEMORY_DIR, manifest["space"], manifest["project"],
            )):
                return await self._rewind_thread(thread_id=thread_id, item_id=item_id)

    async def _rewind_thread(self, *, thread_id: str, item_id: str) -> dict[str, Any]:
        if self._runs.unfinished(thread_id) is not None:
            raise RuntimeError(tr("service.wait_for_the_current_run_to_finish_before_editin"))
        manifest = self.store.load_manifest(thread_id)
        if not self._rewindable(manifest):
            raise ValueError(tr("service.this_task_does_not_support_editing_earlier_messa"))
        turns = await asyncio.to_thread(TimelineIndex(self.store, manifest).editable_turns)
        if item_id not in turns:
            raise ValueError(tr("service.this_message_cannot_be_edited"))
        if manifest["space"] == "productivity":
            events = active_events(await asyncio.to_thread(self.store.read_events, thread_id))
            messages = [event for event in events if event.get("type") == "user_message"
                        and not (event.get("data") or {}).get("steer_id")]
            position = next(index for index, event in enumerate(messages)
                            if event.get("id") == item_id)
            native = next((data["native_turn_id"] for event in events
                           if (data := event.get("data") or {}).get("turn_id") == item_id
                           and data.get("native_turn_id")), None)
            await self._ensure_productivity_session(manifest)
            await self._adapter().rewind(
                thread_id, prompt=str(messages[position].get("content") or ""),
                later=[str(event.get("content") or "") for event in messages[position + 1:]],
                native_turn_id=native,
            )
        else:
            # The next turn rebuilds the agent from the log without the rewound messages.
            self._chat.forget(thread_id)
        await finish_write(self._record_rewind, manifest, item_id)
        return await self._thread(self.store.load_manifest(thread_id))

    def _record_rewind(self, manifest: dict[str, Any], item_id: str) -> None:
        space, project, thread_id = manifest["space"], manifest["project"], manifest["id"]
        self.store.append_event(
            space=space, project=project, session_id=thread_id,
            event_type=REWIND_EVENT, actor="user", data={"turn_id": item_id},
        )
        events = self.store.read_events(thread_id)
        invalidate_rewound_pending(
            session_directory(self.settings.MEMORY_DIR, space, project, thread_id) / "dream.json",
            events,
        )
        register_dream_source(self.store, space, project, thread_id, events)

    def _workspace_root(self, manifest: dict[str, Any]) -> str:
        cwd = manifest.get("cwd") or str(self.settings.active_directory_profile.root_path)
        status = inspect_git_status(cwd)
        return os.path.normcase(str(Path(status.repo_root if status else cwd).resolve()))

    async def _claim_workspace(self, manifest: dict[str, Any]) -> None:
        """Disable per-turn undo when multiple runs can edit the same workspace."""
        thread_id = manifest["id"]
        async with self._runs.workspace_guard:
            root = await asyncio.to_thread(self._workspace_root, manifest)
            peers = self._runs.claim_workspace(thread_id, root)
            self.store.update_manifest(thread_id, undo_checkpoint_shared=bool(peers))
            for peer in peers:
                self.store.update_manifest(peer, undo_checkpoint_shared=True)

    async def cancel_run(self, *, thread_id: str, run_id: str | None = None) -> dict[str, Any]:
        return await self._runs.cancel(thread_id, run_id)

    async def resolve_approval(
        self,
        *,
        thread_id: str,
        approval_id: str,
        decision: str,
    ) -> dict[str, Any]:
        manifest = self.store.load_manifest(thread_id)
        from cleo.routing.approvals import resolve_worker_approval

        node_session = self._workflow_runs.approval_owner(thread_id, approval_id)
        if node_session is not None:
            # A node may ask directly or delegate to a worker with a file-backed approval.
            result = resolve_worker_approval(self.store, node_session, approval_id, decision)
            if result is None:
                result = await self._adapter().resolve_approval(node_session, approval_id, decision)
            self._workflow_runs.approval_resolved(thread_id, approval_id)
            return result
        routed = resolve_worker_approval(self.store, thread_id, approval_id, decision)
        if routed is not None:
            self._runs.drop_approval(thread_id, approval_id)
            return routed
        if manifest["space"] != "productivity":
            raise ValueError("Only productivity tasks can request tool approval.")
        await self._ensure_productivity_session(manifest)
        result = await self._adapter().resolve_approval(thread_id, approval_id, decision)
        self._runs.drop_approval(thread_id, approval_id)
        return result

    async def get_pending_questions(self, *, thread_id: str) -> list[dict]:
        self.store.load_manifest(thread_id)
        if thread_id not in self._productivity_sessions:
            return []
        return [{**q, "threadId": thread_id} for q in self._adapter().pending_questions(thread_id)]

    async def resolve_question(self, *, thread_id: str, question_id: str, answers: dict) -> dict:
        self.store.load_manifest(thread_id)
        if thread_id not in self._productivity_sessions:
            raise ValueError(tr("service.the_connection_expired_and_the_old_question_can"))
        return await self._adapter().resolve_question(thread_id, question_id, answers)

    async def _prepare_harness(self, manifest, provider, implementation, session_id, effort=None,
                               *, access=None, approval=None):
        """Purpose: Prepare a main harness handoff before publishing its route.

        Input: Host manifest, connected provider and effort. Output: Validated native controls.
        """
        account = getattr(implementation, "account_status", None)
        if callable(account) and not (await account()).authenticated:
            raise ValueError(tr(
                "service.value_is_not_signed_in_complete_sign_in_first",
                p0=provider,
            ))
        options = {}
        if effort is not None:
            options["effort"] = effort
        questions = getattr(implementation, "enable_questions", None)
        if callable(questions):
            await questions(session_id)
        if Capability.USER_APPROVALS in capabilities_of(implementation):
            await implementation.enable_user_approvals(session_id)
        preset = self._routing_permission_setting(manifest)
        if preset != "inherit":
            if approval is not None or access is not None:
                raise ValueError("子任务路由使用统一权限，请在设置 → 子任务路由中修改。")
            from cleo.routing.permissions import native_permissions

            options.update(native_permissions(implementation.provider_type, preset))
        if approval is not None:
            options["approval_mode"] = approval
        if access is not None:
            options["sandbox"] = access
        if options:
            await implementation.update_session_options(session_id, **options)

    async def switch_harness(
        self, *, thread_id: str, provider: str, model: str | None = None,
        effort: str | None = None, access: str | None = None, approval: str | None = None,
    ) -> dict[str, Any]:
        """Wait for the entire current turn, then switch without submitting a user message."""
        manifest = self.store.load_manifest(thread_id)
        if manifest["space"] != "productivity":
            raise ValueError(tr("service.this_conversation_does_not_support_switching_tas"))
        selected = self._productivity_provider(provider)
        adapter = self._adapter()
        if not selected.enabled or provider not in adapter.providers:
            raise ValueError(tr(
                "service.harness_value_is_disabled_or_unavailable",
                p0=repr(provider),
            ))
        with self._runs.harness_switch(thread_id):
            active = self._runs.unfinished(thread_id)
            if active is not None:
                # Shield keeps cancelling the picker from cancelling the original turn.
                await asyncio.gather(asyncio.shield(active), return_exceptions=True)
            async with self._runtime_lock(thread_id):
                manifest = self.store.load_manifest(thread_id)
                permissions = {}
                if access is not None:
                    permissions["access"] = access
                if approval is not None:
                    permissions["approval"] = approval
                if permissions:
                    from cleo.desktop.runtime_permissions import validate_permissions

                    validate_permissions(selected.type, permissions)
                if provider == manifest["provider"]:
                    update = dict(permissions)
                    if model:
                        update["model"] = model
                    if effort is not None:
                        update["effort"] = effort
                    return await self._update_runtime(thread_id=thread_id, update=update)

                async def prepare(implementation, session_id):
                    await self._prepare_harness(
                        manifest, provider, implementation, session_id, effort,
                        access=access, approval=approval,
                    )
                    # Existing-schema registration keeps the name usable by older versions.
                    if provider not in self.settings.productivity.providers:
                        from cleo.config.settings import HARNESSES_CONFIG_PATH
                        from cleo.desktop.task_harnesses import register_task_provider

                        register_task_provider(HARNESSES_CONFIG_PATH, provider, selected)
                        self.settings.productivity.providers[provider] = selected

                session = await adapter.switch_session(
                    thread_id, provider, model or selected.model, prepare=prepare,
                )
                self._productivity_sessions[thread_id] = session
                self._runtime_revision(thread_id)
                return self._runtime_profile(self.store.load_manifest(thread_id))

    async def update_runtime(self, *, thread_id: str, update: dict[str, Any]) -> dict[str, Any]:
        async with self._runtime_lock(thread_id):
            if self._runs.is_switching(thread_id):
                raise ValueError(tr("service.harness_switching_is_in_progress_wait_for_handof"))
            return await self._update_runtime(thread_id=thread_id, update=update)

    def _runtime_lock(self, thread_id: str) -> asyncio.Lock:
        return self._runs.runtime_lock(thread_id)

    def _runtime_revision(self, thread_id: str, **changes) -> None:
        manifest = self.store.load_manifest(thread_id)
        self.store.update_manifest(
            thread_id, runtime_settings_revision=manifest.get("runtime_settings_revision", 0) + 1,
            **changes,
        )

    async def _apply_pending_permissions(self, manifest: dict[str, Any]) -> None:
        """Purpose: Apply queued per-harness permissions unless a unified choice supersedes them.

        Input: Reserved session manifest. Output: Native update and guarded queue cleanup.
        """
        pending = manifest.get("pending_runtime_permissions")
        if not pending:
            return
        if self._routing_permission_setting(manifest) != "inherit":
            # Keep the queue until the replacement native permissions succeed.
            return
        # Changes made after this run was reserved belong to the following run.
        latest = self.store.load_manifest(manifest["id"])
        if latest.get("pending_runtime_permissions") != pending:
            return
        if pending["provider"] != manifest["provider"]:
            raise ValueError(tr("service.pending_permissions_belong_to_the_previous_runti"))
        await self._ensure_productivity_session(manifest)
        await self._adapter().update_session_options(manifest["id"], **pending["options"])
        latest = self.store.load_manifest(manifest["id"])
        remaining = latest.get("pending_runtime_permissions")
        self._runtime_revision(
            manifest["id"], pending_runtime_permissions=None if remaining == pending else remaining,
        )

    async def _update_runtime(
        self,
        *,
        thread_id: str,
        update: dict[str, Any],
        command: bool = False,
    ) -> dict[str, Any]:
        manifest = self.store.load_manifest(thread_id)
        if ("access" in update or "approval" in update) \
                and self._routing_permission_setting(manifest) != "inherit":
            raise ValueError("子任务路由使用统一权限，请在设置 → 子任务路由中修改。")
        if "routingMode" in update:
            if len(update) != 1:
                raise ValueError("请单独修改执行模式。")
            self._validate_routing_mode(update["routingMode"])
            if self._runs.is_running(thread_id):
                raise ValueError("请等待当前轮结束后切换执行模式。")
            self._runtime_revision(thread_id, runtime_options={
                **(manifest.get("runtime_options") or {}), "routing_mode": update["routingMode"],
            })
            if manifest["space"] != "productivity":
                self._chat.forget(thread_id)
            return self._runtime_profile(self.store.load_manifest(thread_id))
        if (update.get("permissionProvider") is not None
                and update["permissionProvider"] != manifest["provider"]):
            raise ValueError(tr("service.the_runtime_backend_changed_select_permissions_a"))
        if update.get("discardPendingPermissions") is True:
            self._runtime_revision(thread_id, pending_runtime_permissions=None)
            return self._runtime_profile(self.store.load_manifest(thread_id))
        if manifest["space"] != "productivity":
            if "profileId" not in update:
                return self._runtime_profile(manifest)
            profile_id = str(update["profileId"])
            selected = self._agent_profile(profile_id)
            if self._runs.is_running(thread_id):
                raise ValueError(tr("service.stop_the_current_run_first"))
            previous = self._chat_profile(manifest)
            if (
                getattr(previous, "backend", "api") != getattr(selected, "backend", "api")
                and self._has_chat_history(self.store.read_events(thread_id))
            ):
                raise ValueError(tr("service.changing_connection_type_requires_a_new_conversa"))
            from cleo.agents.profiles import profile_snapshot
            current = (
                manifest.get("runtime_options")
                if isinstance(manifest.get("runtime_options"), dict)
                else {}
            )
            self.store.update_manifest(
                thread_id,
                runtime_options={
                    **current, "agent_profile": profile_id,
                    "chat_profile": profile_snapshot(selected), "chat_native_id": None,
                },
            )
            self._chat.forget(thread_id)
            self.store.append_event(
                session_id=thread_id, space=manifest["space"], project=manifest["project"],
                event_type="context_model_changed", actor="system", data={"model": selected.model},
            )
            return self._runtime_profile(self.store.load_manifest(thread_id))
        options: dict[str, Any] = {}
        if "model" in update:
            options["model"] = str(update["model"])
        if "effort" in update:
            options["effort"] = str(update["effort"])
        if "serviceTier" in update:
            self._validate_service_tier(
                self._session_capabilities(manifest), update["serviceTier"],
            )
            options["service_tier"] = update["serviceTier"]
        if "access" in update:
            options["sandbox"] = str(update["access"])
        if "approval" in update:
            options["approval_mode"] = str(update["approval"])
        permission_update = "access" in update or "approval" in update
        if permission_update:
            from cleo.desktop.runtime_permissions import validate_permissions

            validate_permissions(self._session_provider_type(manifest), update)
        await self._ensure_productivity_session(manifest)
        if permission_update and self._runs.is_running(thread_id) and not command:
            if set(options) - {"sandbox", "approval_mode"}:
                raise ValueError(tr("service.change_models_and_permissions_separately_during"))
            previous = manifest.get("pending_runtime_permissions") or {}
            saved = (previous.get("options", {})
                     if previous.get("provider") == manifest["provider"] else {})
            self._runtime_revision(thread_id, pending_runtime_permissions={
                "provider": manifest["provider"], "options": {**saved, **options},
            })
            return self._runtime_profile(self.store.load_manifest(thread_id))
        if permission_update:
            pending = manifest.get("pending_runtime_permissions") or {}
            if pending.get("provider") == manifest["provider"]:
                options = {**pending["options"], **options}
        if options:
            await self._adapter().update_session_options(thread_id, **options)
            self._runtime_revision(
                thread_id, **({"pending_runtime_permissions": None} if permission_update else {}),
            )
        return self._runtime_profile(self.store.load_manifest(thread_id))

    async def get_config_templates(self) -> dict[str, str]:
        root = Path(__file__).resolve().parents[2]
        return {
            "cleo": (root / "cleo/config/templates/cleo.example.json").read_text(encoding="utf-8"),
            "harnesses": (root / "cleo/config/templates/harnesses.example.json").read_text(
                encoding="utf-8"
            ),
        }

    async def get_model_settings(self) -> dict[str, Any]:
        return read_model_settings(self.settings.PROFILE_DIR)

    def _routing_controls(self):
        """Purpose: Share routing settings with desktop RPC. Output: local controls."""
        from cleo.desktop.routing_settings import RoutingControls

        return RoutingControls(self.settings, self.store, self._adapter())

    async def get_routing_settings(self, refresh: bool = False) -> dict[str, Any]:
        """Purpose: Inspect routing without model calls. Input: refresh flag. Output: view."""
        return await self._routing_controls().view(refresh)

    async def save_routing_settings(self, update: dict) -> dict[str, Any]:
        """Purpose: Apply user routing edits. Input: policy changes. Output: updated view."""
        return await self._routing_controls().save(update)

    async def refresh_routing_benchmarks(self) -> dict[str, Any]:
        """Purpose: Manually update benchmark metadata. Output: cache status and policy."""
        return await self._routing_controls().refresh_benchmarks()

    async def submit_routing_feedback(self, update: dict) -> dict[str, Any]:
        """Purpose: Persist explicit user attribution. Output: refreshed routing view."""
        return await self._routing_controls().submit_feedback(update)

    async def save_benchmark_connection(self, update: dict) -> dict[str, Any]:
        """Purpose: Save backend-only benchmark credentials. Input: edits. Output: safe metadata."""
        return await self._routing_controls().save_benchmark_connection(update)

    async def get_agent_instructions(self) -> dict[str, Any]:
        path = Path(self.settings.active_directory_profile.root_path) / "AGENTS.md"
        return {
            "path": str(path),
            "content": path.read_text(encoding="utf-8-sig") if path.is_file() else "",
            "exists": path.is_file(),
        }

    async def get_config_status(self) -> dict[str, Any] | None:
        """Purpose: Report whether the latest configuration change applied.

        Input: None. Output: ``{"version", "error", "restartRequired"}``, or None when this
        backend applies configuration only at startup. The protocol server reloads edited
        files before each request, so this call also applies an edit made outside the app.
        """
        return self._config.status() if self._config is not None else None

    async def get_runtime_catalog(self) -> dict[str, Any]:
        """Purpose: The chat profiles and development harnesses a new task can pick.

        Output: Enabled harnesses from settings, as the adapter registers them. Building the
        adapter here imported every harness SDK before the first screen (#183).
        """
        profiles = [
            {
                "id": name,
                "label": profile.display_name or name,
                "provider": profile.provider,
                "model": profile.model,
                "maxTokens": profile.max_tokens,
                "active": name == self._active_agent_profile_id(),
            }
            for name, profile in sorted(self._agent_profiles().items())
        ]
        from cleo.desktop.runtime_permissions import default_permissions, permission_choices

        providers = []
        for name, provider in task_providers(self.settings.productivity).items():
            if not provider.enabled:
                continue
            providers.append(
                {
                    "id": name,
                    "type": provider.type,
                    "defaultModel": provider.model,
                    "modelSource": "dynamic",
                    # The presets a draft can pick before its session exists; a live session
                    # may later narrow them with the harness's own restrictions.
                    "permissionOptions": permission_choices(provider.type),
                    "defaultPermissions": default_permissions(provider.options, provider.type),
                }
            )
        return {
            "nonProductivityProfiles": profiles,
            "productivityProviders": providers,
            "defaultNonProductivityProfile": self._active_agent_profile_id(),
            "defaultProductivityProvider": self.settings.productivity.default_provider,
            "defaultRoutingMode": self._routing_mode(None),
        }

    async def edit_preference(
        self, *, space: str, project: str, original: str, replacement: str | None,
    ) -> None:
        from cleo.desktop.preferences import edit_preference

        if self._memory_closed:
            raise ValueError("Memory consolidation is stopped for shutdown")
        async with self._memory_operation():
            await finish_write(edit_preference, self.settings.MEMORY_DIR, space=space,
                               project=project, original=original, replacement=replacement)

    async def get_workflow_examples(self, *, project_id_value: str) -> list[dict[str, Any]]:
        from cleo.desktop.workflow_examples import list_examples

        name = project_name_from_id(project_id_value)
        if (project_id("productivity", name) != project_id_value
                or self.runtime.is_project_removed("productivity", name)):
            raise ValueError(tr("workflows.examples_invalid"))
        return await asyncio.to_thread(list_examples, self.store, name)

    async def list_swarms(self, *, thread_id: str) -> list[dict[str, Any]]:
        from cleo.routing.swarm import list_swarms

        manifest = self.store.load_manifest(thread_id)
        return await asyncio.to_thread(
            list_swarms, self.store.memory_root / ".routing", manifest["id"])

    async def workflow_from_swarm(self, *, thread_id: str, swarm_id: str) -> dict[str, Any]:
        from cleo.desktop.swarm_export import swarm_draft

        manifest = self.store.load_manifest(thread_id)
        return await asyncio.to_thread(
            swarm_draft, self.store.memory_root / ".routing", manifest["id"], swarm_id)

    async def get_workflow_lessons(self) -> list[dict[str, Any]]:
        from cleo.workflows.lessons import list_lessons

        return await asyncio.to_thread(list_lessons, self.settings.DATA_DIR)

    async def save_workflow_lesson(self, *, run_id: str, node_id: str, text: str) -> dict[str, Any]:
        from cleo.workflows.lessons import save_lesson

        run = self._workflow_runs.completed(run_id)
        return await asyncio.to_thread(save_lesson, self.settings.DATA_DIR, run, node_id, text)

    async def forget_workflow_lesson(self, *, lesson_id: str) -> None:
        from cleo.workflows.lessons import forget_lesson

        await asyncio.to_thread(forget_lesson, self.settings.DATA_DIR, lesson_id)

    async def plan_workflow_fork(self, *, run_id: str, node_id: str) -> dict[str, list[str]]:
        from cleo.workflows.fork import plan_fork

        return plan_fork(self._workflow_runs.completed(run_id), node_id)

    def _workflow_library(self) -> WorkflowLibrary:
        return WorkflowLibrary(self.settings.DATA_DIR / "workflows", self.settings.productivity)

    async def get_workflow_library(self) -> dict[str, Any]:
        """Output: Saved workflows, kept node definitions and the harnesses a node can run on."""
        return self._workflow_library().view()

    async def save_workflow(self, *, definition: dict[str, Any]) -> dict[str, Any]:
        return self._workflow_library().save(definition)

    async def remove_workflow(self, *, workflow_id: str) -> None:
        self._workflow_library().remove(workflow_id)

    async def save_workflow_role(self, *, fields: dict[str, Any]) -> dict[str, Any]:
        return self._workflow_library().save_role(fields)

    async def remove_workflow_role(self, *, role_id: str) -> None:
        self._workflow_library().remove_role(role_id)

    async def draft_workflow_node(self, *, intent: str, definition: dict[str, Any],
                                  node_id: str) -> dict[str, Any]:
        """Purpose: Have an agent write one node's definition from a sentence. Nothing is saved.

        Output: The node's name, responsibility and access.
        """
        return await self._workflow_runs.draft_node(intent, definition, node_id)

    async def get_local_skills(
        self, *, provider: str, project_path: str | None = None
    ) -> list[dict]:
        """Purpose: Discover draft skills without creating a session or changing user stores.

        Input: Selected provider and project path. Output: Read-only selectable catalog.
        """
        from cleo.desktop.skills import discover_skills

        settings = self._productivity_provider(provider)
        if not settings.enabled:
            return []
        harness = {"codex_sdk": "codex", "claude_sdk": "claude"}.get(settings.type, "")
        root = project_path or str(self.settings.active_directory_profile.root_path)
        return [skill.entry() for skill in discover_skills(harness, root, PRODUCTIVITY_COMMANDS)]

    async def get_harness_sync(self) -> list[dict[str, Any]]:
        """Purpose: Compare Cleo's Claude/Codex directories with the local harness setup.

        Input: None. Output: Per-harness item states and settings Cleo lacks; nothing changes.
        """
        from cleo.integrations.harness_home import harness_home
        from cleo.integrations.harness_import import sync_status

        return await asyncio.to_thread(
            lambda: [sync_status(name, harness_home(name)) for name in ("claude", "codex")]
        )

    async def sync_harness_items(
        self, *, harness: str, direction: str, items: list[str], settings: bool = False,
    ) -> dict[str, list[str]]:
        """Purpose: Copy user-selected items between Cleo and the local harness.

        Input: Harness, ``import``/``export`` direction, item IDs, optional settings import.
        Output: Copied and skipped IDs; existing target files are never overwritten.
        """
        from cleo.integrations.harness_home import harness_home
        from cleo.integrations.harness_import import sync_items

        if harness not in {"claude", "codex"}:
            raise ValueError(f"Unknown harness: {harness}")
        if not isinstance(items, list) or len(items) > 500:
            raise ValueError("items must be a list of at most 500 entries")
        return await asyncio.to_thread(
            sync_items, harness, harness_home(harness), direction, items, settings=bool(settings),
        )

    async def get_harness_usage(self, *, provider: str) -> dict[str, Any]:
        """Purpose: How much of its plan the account a task harness is signed in to has used.

        Input: Provider name. Output: ``{"windows": [...]}`` in the harness's own order, each
        with its length in minutes, percent used, reset time (epoch seconds) and scope. Empty
        when the harness has no such reading or it could not be read.
        """
        now = asyncio.get_running_loop().time()
        cached = self._harness_usage.get(provider)
        if cached and now - cached[0] < 60:
            return {"windows": cached[1]}
        try:
            async with asyncio.timeout(40):
                rows = await self._adapter().account_usage(provider)
        except Exception as error:
            self._debug(f"Account usage unavailable for {provider}: {error!r}")
            return {"windows": []}
        windows = [
            {"minutes": row.window_minutes, "percent": row.used_percent,
             "resetsAt": row.resets_at, "scope": row.scope}
            for row in rows
        ]
        self._harness_usage[provider] = (now, windows)
        return {"windows": windows}

    async def get_productivity_models(
        self,
        *,
        provider: str,
        project_path: str | None = None,
    ) -> dict[str, Any]:
        """Purpose: Discover task models in the selected harness and project.

        Input: Provider name and optional task directory.
        Output: Live catalog, with configured/default choices for older ACP runtimes.
        """
        provider_settings = self._productivity_provider(provider)
        if not provider_settings.enabled or provider not in self._adapter().providers:
            raise ValueError(f"Productivity provider is not available: {provider}")

        project_root = project_path or str(self.settings.active_directory_profile.root_path)
        async with asyncio.timeout(60):
            if provider_settings.type in {"acp", "claude_sdk", "antigravity_sdk"}:
                control = self._adapter().provider_control(provider)
                models = await control.list_models(project_root)
                source = "acp" if provider_settings.type == "acp" else "sdk"
            else:
                models = await self._adapter().list_models(provider)
                source = "sdk"
            if provider_settings.type == "acp" and not models:
                identifiers = list(
                    dict.fromkeys(
                        [
                            *([provider_settings.model] if provider_settings.model else []),
                            *provider_settings.models,
                        ]
                    )
                )
                models = tuple(
                    self._configured_harness_model(identifier, provider_settings.model)
                    for identifier in identifiers
                )
                source = "config"
                if not models:
                    models = (
                        HarnessModel(
                            id="default",
                            display_name="Harness default",
                            description="Model selection is managed by the ACP harness",
                            is_default=True,
                            default_effort=None,
                            supported_efforts=(),
                        ),
                    )
        if not models:
            raise ValueError(f"Provider {provider!r} did not expose any selectable models.")
        return {
            "provider": provider,
            "source": source,
            "models": [self._harness_model(model) for model in models],
        }

    async def save_model_profile(self, *, profile: dict[str, Any]) -> dict[str, Any]:
        if self._runs.any_running():
            raise ValueError(tr("service.wait_for_the_current_task_to_finish_before_chang"))
        if profile.get("backend", "api") != "api":
            await self.check_subscription(profile=profile)
            if self._runs.any_running():
                raise ValueError(tr("service.wait_for_the_current_task_to_finish_before_chang"))
        return self._reloaded(save_model_profile(self.settings.PROFILE_DIR, profile))

    async def save_dream_settings(
        self, *, selection: str, model: str | None = None,
    ) -> dict[str, Any]:
        if selection != "mode:disabled" and self._runs.any_running():
            raise ValueError(tr("service.wait_for_the_current_task_to_finish_before_chang_2"))
        result = self._reloaded(save_dream_settings(self.settings.PROFILE_DIR, selection, model))
        await self._background_memory.cancel()
        await self._cancel_manual_memory()
        return result

    def _require_idle_configuration(self) -> None:
        if self._runs.any_running():
            raise ValueError(tr("service.wait_for_the_current_task_to_finish_before_chang"))

    async def check_model_connection(self, *, connection: dict[str, Any]) -> dict[str, Any]:
        from cleo.config.settings import AgentProfile
        from cleo.integrations.model_catalog import list_api_models
        from cleo.integrations.subscriptions import inspect_connection

        if connection.get("profileId"):
            profile = self._agent_profile(str(connection["profileId"]))
        else:
            profile = AgentProfile(
                backend=connection.get("backend", "api"), provider=connection["provider"],
                model="default", api_key=connection.get("apiKey") or "",
                base_url=connection.get("baseUrl") or None,
                executable=connection.get("executable") or None,
            )
        try:
            async with asyncio.timeout(60):
                return await (
                    list_api_models(profile) if profile.backend == "api"
                    else inspect_connection(profile)
                )
        except TimeoutError as exc:
            raise ValueError(tr("service.connection_verification_timed_out_check_sign_in")) from exc

    async def create_model_connection(self, *, connection: dict[str, Any]) -> dict[str, Any]:
        self._require_idle_configuration()
        if connection.get("backend", "api") != "api":
            await self.check_model_connection(connection=connection)
            self._require_idle_configuration()
        return self._reloaded(create_model_connection(self.settings.PROFILE_DIR, connection))

    async def select_chat_model(self, *, profile_id: str, model: str) -> dict[str, Any]:
        self._require_idle_configuration()
        return self._reloaded(select_chat_model(self.settings.PROFILE_DIR, profile_id, model))

    async def rename_model_connection(self, *, profile_id: str, label: str) -> dict[str, Any]:
        self._require_idle_configuration()
        return self._reloaded(rename_model_connection(self.settings.PROFILE_DIR, profile_id,
                                                      label))

    async def remove_model_connection(self, *, profile_id: str) -> dict[str, Any]:
        self._require_idle_configuration()
        if self.runtime.current_thread_id:
            try:
                manifest = self.store.load_manifest(self.runtime.current_thread_id)
            except FileNotFoundError:
                manifest = {}
            if manifest.get("space") == "non_productivity" and (
                manifest.get("runtime_options") or {}
            ).get("agent_profile") == profile_id:
                raise ValueError(tr("service.the_current_conversation_is_using_this_connectio"))
        return self._reloaded(remove_model_connection(self.settings.PROFILE_DIR, profile_id))

    async def get_subscription_catalog(self) -> list[dict[str, Any]]:
        from cleo.integrations.subscriptions import runtime_definitions

        return [{"backend": key, **value} for key, value in runtime_definitions().items()]

    async def start_subscription_login(self, *, profile: dict[str, Any]) -> dict[str, Any]:
        from cleo.config.settings import AgentProfile
        from cleo.integrations.subscriptions import runtime_definitions

        if profile.get("backend") not in runtime_definitions():
            raise ValueError("Unsupported subscription runtime")
        candidate = AgentProfile(
            backend=profile["backend"], provider=profile["backend"], model="default",
            executable=profile.get("executable") or None,
        )
        return self._subscription_logins.start(
            candidate, self.settings.active_directory_profile.root_path,
        )

    async def read_subscription_login(self, *, login_id: str) -> dict[str, Any]:
        return self._subscription_logins.read(login_id)

    async def cancel_subscription_login(self, *, login_id: str) -> dict[str, Any]:
        return await self._subscription_logins.cancel(login_id)

    async def check_subscription(self, *, profile: dict[str, Any]) -> dict[str, Any]:
        from cleo.config.settings import AgentProfile
        from cleo.integrations.subscriptions import inspect_connection

        candidate = AgentProfile(
            backend=profile["backend"], provider=profile["backend"],
            model=profile.get("model") or "default", executable=profile.get("executable") or None,
        )
        try:
            async with asyncio.timeout(60):
                return await inspect_connection(candidate)
        except TimeoutError as exc:
            raise ValueError(tr(
                "service.connection_verification_timed_out_check_the_offi",
            )) from exc

    async def save_agent_instructions(self, *, content: str) -> dict[str, Any]:
        if not isinstance(content, str):
            raise TypeError("Agent instructions must be text.")
        path = Path(self.settings.active_directory_profile.root_path) / "AGENTS.md"
        path.parent.mkdir(parents=True, exist_ok=True)
        temporary_path = path.with_name(f".{path.name}.tmp")
        temporary_path.write_text(content, encoding="utf-8", newline="")
        temporary_path.replace(path)
        self._chat.forget_all()
        return {
            "path": str(path),
            "content": content,
            "exists": True,
        }

    async def reset_workspace(self) -> dict[str, Any]:
        async with self._memory_operation():
            return await self._reset_workspace()

    async def _reset_workspace(self) -> dict[str, Any]:
        from cleo.integrations.workspace import reset_workspace_to_main

        async with self._runs.workspace_guard:
            root = await asyncio.to_thread(self._workspace_root, {})
            if self._runs.workspace_in_use(root):
                raise ValueError(tr("service.this_workspace_has_running_tasks_wait_for_them_t"))
            await asyncio.to_thread(
                reset_workspace_to_main, self.settings.active_directory_profile.root_path
            )
        return {"reset": True}

    async def undo_changes(self, *, thread_id: str) -> dict[str, Any]:
        """Undo only the changes made by the latest productivity turn."""
        async with self._runs.workspace_guard:
            manifest = self.store.load_manifest(thread_id)
            root = await asyncio.to_thread(self._workspace_root, manifest)
            if self._runs.workspace_in_use(root):
                raise ValueError(tr("service.this_workspace_has_running_tasks_wait_for_them_t_2"))
            if manifest.get("undo_checkpoint_shared"):
                raise ValueError(
                    tr("service.this_run_shared_the_workspace_with_other_tasks_a")
                )
            result = await self._undo_changes(thread_id=thread_id)
        return {**result, "workspace": await self.load_workspace()}

    async def _undo_changes(self, *, thread_id: str) -> dict[str, Any]:
        manifest = self.store.load_manifest(thread_id)
        if manifest["space"] != "productivity":
            raise ValueError(tr("service.only_development_tasks_can_revert_git_changes"))
        if self._runs.is_running(thread_id):
            raise ValueError(tr("service.the_task_is_running_stop_it_before_reverting"))
        cwd = manifest.get("cwd")
        if not cwd:
            raise ValueError(tr("service.this_task_has_no_working_directory_and_cannot_be"))
        if inspect_git_status(cwd) is None:
            raise ValueError(tr("service.the_working_directory_is_not_a_git_repository_so"))
        checkpoint = manifest.get("undo_checkpoint")
        if not isinstance(checkpoint, dict):
            raise ValueError(tr("service.the_latest_reply_has_no_recorded_git_changes_to"))

        result = await asyncio.to_thread(undo_git_checkpoint, checkpoint)
        self.store.update_manifest(thread_id, undo_checkpoint=None)
        return {"restoredFiles": result.restored_count}

    def _reloaded(self, result: Any) -> Any:
        """Purpose: Apply a configuration file the desktop just wrote, then pass its result on."""
        if self._config is not None:
            self._config.reload()
        return result

    def _settings_changed(self, old: Any, new: Any) -> None:
        """Purpose: Point long-lived objects at a reloaded configuration.

        Input: Previous and new settings. Output: None. Chat agents are rebuilt lazily on their
        next turn (see ``ChatRuntime.stream``); harness providers are swapped for new sessions while
        live sessions keep theirs.
        """
        if (not new.active_profiles.background_memory_enabled
                or not new.active_profiles.dream_enabled):
            self._background_memory.request_cancel()
        if not new.active_profiles.dream_enabled:
            for task in self._manual_memory_tasks:
                if not task.done() and not task.cancelling():
                    task.cancel()
        adapter = self._adapter_instance
        if adapter is None or not hasattr(adapter, "provider_settings"):
            return
        if old.productivity == new.productivity:
            return
        from cleo.integrations.harnesses.factory import sync_providers

        sync_providers(adapter, new.productivity.model_copy(update={
            "providers": task_providers(new.productivity),
        }))

    async def shutdown(self) -> None:
        self._memory_closed = True
        self._closed_for_release = True
        for timer in self._release_timers.values():
            timer.cancel()
        self._release_timers.clear()
        await self._background_memory.cancel(close=True)
        await self._cancel_manual_memory()
        from cleo.computer.host import controller
        from cleo.integrations.computer import close_connections
        await close_connections()
        # Release any key or button a local-desktop action still holds.
        await controller().stop("exit")
        await self._subscription_logins.close()
        for thread_id, agent in self._chat.agents.items():
            try:
                manifest = self.store.load_manifest(thread_id)
                await self._sync_chat(agent, manifest, "completed")
            except (FileNotFoundError, OSError, ValueError):
                continue
        if self._adapter_instance is not None:
            try:
                await self._adapter_instance.aclose()
            except Exception:
                pass

    async def _place_live_item(self, manifest: dict[str, Any], state: dict[str, Any],
                               event: Any, projected: dict[str, Any]) -> None:
        """Purpose: Give a live timeline item the place its saved form has in the history.

        Input: The session, the stream's projection state, the harness event and one event
        ``stream_event_item`` made of it. Output: None; a shown item or question gets the
        ``cursor`` and ``order`` of the saved item with its id, once it is saved. The lookup is
        made once per item and stream.
        """
        visible = (projected.get("item")
                   if projected["type"] in {"upsert-item", "turn-started"}
                   else projected.get("request")
                   if projected["type"] == "question-request" else None)
        if visible is None or not (
            event.data.get("turn_id") or projected["type"] == "turn-started"
        ):
            return
        key = f"cursor:{visible['id']}"
        if key not in state:
            state[key] = await asyncio.to_thread(
                TimelineIndex(self.store, manifest).location_for, visible["id"],
            )
        if state[key]:
            visible.update(state[key])

    async def _stream_productivity(
        self,
        manifest: dict[str, Any],
        prompt: str,
        attachments: list[dict[str, Any]],
        emit: Emit,
        *,
        steer_ids: list[str] | None = None,
        display_prompt: str | None = None,
    ) -> None:
        from cleo.runtime.timing import current_timing, mark, stage

        timing = current_timing.get()
        reused = manifest["id"] in self._productivity_sessions
        if timing is not None:
            # Whether this send waited on the harness to start and resume the session (#183).
            timing.summary["sessionOpen"] = "reused" if reused else "resumed"
        with stage(tr_all("service.open_harness_session")):
            await self._ensure_productivity_session(manifest)
        mark("sessionReady")
        try:
            capabilities = self._session_capabilities(manifest)
        except (AttributeError, KeyError, ValueError):
            # An unknown harness name: neither history sync nor the acceptance mark applies.
            capabilities = frozenset()
        unsettled = self._handoff_state("unsettled")
        still_running = False
        if manifest["id"] in unsettled and Capability.HISTORY_SYNC in capabilities:
            # The session was opened (by this send, a permission change or anything else)
            # since its history was last settled. Holding the writer from a new app-server, the
            # read is complete: turns another client ran go before this one, and messages whose
            # delivery was unknown are settled (#210). Until a read succeeds, every send reads
            # again, and none is submitted: it would be logged ahead of turns it follows.
            detached = self._handoff_state("detached")
            try:
                history = await self._adapter().sync_native_history(
                    str(manifest["provider"]), manifest["id"], authoritative=True)
            except Exception as exc:
                if manifest["id"] in detached:
                    # The process left to finish a turn no longer answers: it is closed, and
                    # the next send resumes the session afresh.
                    detached.discard(manifest["id"])
                    self._handoff_state("broken").add(manifest["id"])
                    try:
                        await self._close_broken(manifest["id"])
                    except Exception as close_error:
                        self._debug(f"Closing a broken harness session failed: {close_error}")
                raise RuntimeError(tr("service.could_not_read_native_history", p0=exc)) from exc
            if manifest["id"] in detached:
                still_running = isinstance(history, dict) and bool(history.get("running"))
                if not still_running:
                    detached.discard(manifest["id"])
            if not still_running:
                self._handoff_state("unsettled").discard(manifest["id"])
        elif Capability.HISTORY_SYNC not in capabilities:
            self._handoff_state("unsettled").discard(manifest["id"])
        # The window's run id names one operation, and an operation runs at most once (#210):
        # replaying one that reached the harness sends nothing, whether it arrived on its first
        # send or on a later one. Input added to a run (``steer_ids``) belongs to the same run.
        run_id = (self._runs.run_ids.get(manifest["id"])
                  if not steer_ids and manifest["id"] in self._handoff_state("named") else None)
        if run_id:
            latest = self.store.load_manifest(manifest["id"])
            retry_of = (latest.get("operations") or {}).get(run_id)
            state = ((latest.get("unconfirmed_turns") or {}).get(retry_of) or {}).get("state")
            if run_id in (latest.get("delivered_operations") or ()) or state == "delivered":
                await emit({"type": "delivery", "status": "already-delivered"})
                raise ValueError(tr("service.message_already_delivered"))
            if state == "unknown":
                raise RuntimeError(tr("service.delivery_still_unknown"))
        if still_running:
            # The harness is still running the message it took without answering; nothing is
            # submitted behind it, and this message may be sent again once that turn ends.
            raise RuntimeError(tr("service.previous_turn_still_running"))
        turn_title = " ".join((display_prompt or prompt).split())[:80]
        checkpoint = None
        previous_checkpoint = manifest.get("undo_checkpoint")
        if isinstance(previous_checkpoint, dict):
            try:
                await asyncio.to_thread(discard_git_checkpoint, previous_checkpoint)
            except (OSError, RuntimeError, ValueError):
                # A stale private ref does not affect the working tree or the new turn.
                pass
        self.store.update_manifest(manifest["id"], undo_checkpoint=None)
        try:
            checkpoint = await asyncio.to_thread(
                create_git_checkpoint,
                manifest.get("cwd") or ".",
                manifest["id"],
            )
        except (OSError, RuntimeError, ValueError) as exc:
            self._debug(f"Git checkpoint unavailable for {manifest['id']}: {exc}")
            await self._notice(
                emit, tr("service.this_turn_cannot_be_undone"),
                tr("service.git_could_not_save_the_revert_record_value_chang", p0=exc),
                "warning",
            )
        attachment_items = attachment_records(attachments)
        if attachment_items:
            # The conversation shows the user's text with attachment chips; only the
            # agent sees the file list.
            display_prompt = display_prompt or prompt
            prompt = f"{prompt}\n\nAttached local files:\n" + "\n".join(
                f"- {item['path']}" for item in attachment_items
            )
        state: dict[str, Any] = {"run_id": secrets.token_hex(6)}
        usage = ContextWindowUsage(
            window_tokens=self._runtime_profile(manifest)["contextWindow"],
        )
        provider_type = self._session_provider_type(manifest)

        async def refresh_changes(*, force: bool = False) -> None:
            diff = await asyncio.to_thread(read_git_diff, manifest.get("cwd") or ".")
            changes = final_changes_from_diff(diff, state)
            if not force and changes == state.get("changes:emitted"):
                return
            state["changes:emitted"] = changes
            await emit({"type": "changes", "changes": changes})

        def delivered() -> None:
            """Purpose: Record that this operation reached the harness, once."""
            if run_id and not state.get("operation:delivered"):
                state["operation:delivered"] = True
                self._operation_delivered(manifest["id"], run_id)

        async def on_event(event: Any) -> None:
            from cleo.harnesses.events import capture_context_usage

            if not state.get("delivery") and event.type not in {"turn_started", "status",
                                                                "usage"}:
                # The harness answered for this message: it was received (#183, #210).
                state["delivery"] = "received"
                delivered()
                await emit({"type": "delivery", "status": "received"})
            if event.type == "runtime_turn_started":
                mark("accepted")
                steering = self._runs.steering_for(manifest["id"])
                if steering:
                    steering.native_ready(event.data["native_turn_id"])
                return
            if event.type not in {"turn_started", "status", "usage"} and not input_echo(event):
                # The first thing the harness itself sends back for this turn (#183); the
                # harness repeating the user's own message is not a reply.
                mark("firstEvent")
            steering = self._runs.steering_for(manifest["id"])
            if (steering and steering.batch and event.data.get("turn_id") == steering.turn_id
                    and event.type in {"permission_request", "question_request"}):
                await steering.boundary_received()
            capture_context_usage(event, usage)
            if (event.type == "usage"
                    or event.data.get("provider_event_type") == "thread/tokenUsage/updated"):
                from cleo.runtime.task_usage import task_usage

                await emit({"type": "task-usage", "usage": await asyncio.to_thread(
                    task_usage, self.store, manifest["id"],
                )})
            for projected in stream_event_item(event, state):
                if projected["type"] == "approval-request":
                    request = {**projected["request"], "threadId": manifest["id"]}
                    self._runs.add_approval(manifest["id"], request)
                elif projected["type"] == "approval-resolved":
                    self._runs.drop_approval(manifest["id"], projected["response"]["id"])
                if projected.get("type") == "changes":
                    state["changes:emitted"] = projected.get("changes")
                await self._place_live_item(manifest, state, event, projected)
                await emit(projected)
            if provider_type == "acp" and event.type == "tool_result":
                payload = event.data.get("payload")
                status = payload.get("status") if isinstance(payload, dict) else None
                if status in {"completed", "failed"}:
                    await refresh_changes()
            if usage.used_tokens is not None:
                await emit({"type": "usage", "usage": usage_view(usage)})

        try:
            result = await self._adapter().prompt(
                manifest["id"], prompt, on_event=on_event,
                **({"display_prompt": display_prompt} if display_prompt else {}),
                **({"steer_ids": steer_ids} if steer_ids else {}),
                **({"attachments": attachment_items} if attachment_items else {}),
            )
            if result.response:
                # A harness that only returns the finished reply replies here (#183): marked
                # now, before the local saving below, which is not the harness's time.
                mark("firstEvent")
            delivered()
        except TurnRejectedError:
            # The harness refused the turn: nothing ran, the message may be sent again.
            await emit({"type": "delivery", "status": "not-received"})
            raise
        except SubmissionUncertainError as exc:
            if not state.get("delivery"):
                await emit({"type": "delivery",
                            "status": "received" if exc.submitted else "unknown"})
            # This operation (the window's run id) is now this turn; retrying it later is checked
            # against the turn's delivery instead of being sent again (#210). The record of an
            # operation still unknown is never dropped for newer ones.
            if exc.submitted:
                delivered()
            if run_id and getattr(exc, "turn_key", None):
                latest = self.store.load_manifest(manifest["id"])
                operations = dict(latest.get("operations") or {})
                operations.pop(run_id, None)
                operations[run_id] = exc.turn_key
                unconfirmed = latest.get("unconfirmed_turns") or {}
                self.store.update_manifest(manifest["id"], operations=settled_tail(
                    operations,
                    lambda _run, key: (unconfirmed.get(key) or {}).get("state") == "unknown",
                ))
            if exc.submitted and getattr(exc, "running", False) and getattr(
                    exc, "connected", False):
                # Only the answer was late: the harness took the message and is running it.
                # Its process is left to finish and save that turn (stopping it would end the
                # turn); the session stays here until a read shows the turn has ended.
                self._handoff_state("detached").add(manifest["id"])
                self._handoff_state("unsettled").add(manifest["id"])
                raise
            # The connection is broken: the next send resumes the session afresh, and that
            # resume settles whether this message arrived. A session whose app-server could not
            # be stopped stays listed, so the next send or release closes it first.
            self._handoff_state("broken").add(manifest["id"])
            try:
                await self._close_broken(manifest["id"])
            except Exception as close_error:
                self._debug(f"Closing a broken harness session failed: {close_error}")
            raise
        finally:
            from cleo.runtime.timing import phase

            if timing is not None and "accepted" not in (timing.summary.get("marks") or {}):
                # This harness did not acknowledge the turn on its own (Codex does); the
                # first reply event is the earliest sign it was received.
                timing.unavailable(tr_all("service.harness_acceptance_signal"))
            error = sys.exception()
            phase(tr_all("service.collect_file_changes_and_save_results"), previous_status=(
                "cancelled" if isinstance(error, asyncio.CancelledError)
                else "failed" if error else "completed"
            ))
            for projected in finalize_stream_tools(state):
                await emit(projected)
            change_set = None
            exact_history_available = False
            if checkpoint is not None:
                try:
                    completed_checkpoint = await asyncio.to_thread(
                        finalize_git_checkpoint,
                        checkpoint,
                    )
                    if self.store.load_manifest(manifest["id"]).get("undo_checkpoint_shared"):
                        raise ValueError(
                            "Concurrent workspace edits cannot be attributed to one turn"
                        )
                    self.store.update_manifest(
                        manifest["id"],
                        undo_checkpoint=completed_checkpoint.to_dict(),
                    )
                except (OSError, RuntimeError, ValueError) as exc:
                    await asyncio.to_thread(discard_git_checkpoint, checkpoint)
                    self.store.update_manifest(manifest["id"], undo_checkpoint=None)
                    self._debug(f"Git checkpoint finalization failed for {manifest['id']}: {exc}")
                else:
                    try:
                        turn_diff = await asyncio.to_thread(
                            read_git_checkpoint_diff,
                            completed_checkpoint,
                        )
                        if self.store.load_manifest(manifest["id"]).get("undo_checkpoint_shared"):
                            raise ValueError(
                                "Concurrent workspace edits cannot be attributed to one turn"
                            )
                        if turn_diff:
                            persisted = self.store.append_event(
                                space=str(manifest["space"]),
                                project=str(manifest["project"]),
                                session_id=str(manifest["id"]),
                                event_type="turn_diff",
                                actor=str(manifest["provider"]),
                                content=turn_diff,
                                data={"title": turn_title},
                            )
                            history = change_history_from_events([persisted])
                            change_set = history[0] if history else None
                        exact_history_available = True
                    except (OSError, RuntimeError, ValueError) as exc:
                        self._debug(f"Git change history unavailable for {manifest['id']}: {exc}")
            if not exact_history_available:
                streamed_changes = state.get("changes:latest")
                if isinstance(streamed_changes, list) and streamed_changes:
                    change_set = {
                        "id": f"live-turn-{state['run_id']}",
                        "title": turn_title or tr("projection.agent_changes"),
                        "createdAt": tr("projection.just_now"),
                        "changes": [
                            dict(change) for change in streamed_changes if isinstance(change, dict)
                        ],
                    }
            if change_set is not None:
                await emit({"type": "change-history", "changeSet": change_set})
            # Publish the durable phase on success AND uncertain/failed submissions.
            # The renderer must not keep the pre-turn "prepared" profile indefinitely.
            await emit({"type": "runtime", "runtime": self._runtime_profile(
                self.store.load_manifest(manifest["id"]),
            )})
        if result.response and state.get("assistant") != result.response:
            await emit(
                {
                    "type": "upsert-item",
                    "item": {
                        "id": f"{state['run_id']}:answer",
                        "type": "message",
                        "role": "assistant",
                        "content": result.response,
                        "time": "",
                        "turnId": state["run_id"],
                    },
                }
            )
        await refresh_changes(force=True)
        # Git history may append a final event after the harness committed its answer.
        publication = asyncio.create_task(asyncio.to_thread(
            self.store.refresh_compact, manifest["id"], materialize=False,
        ))
        while not publication.done():
            try:
                await asyncio.shield(publication)
            except asyncio.CancelledError:
                if publication.cancelled():
                    raise
                asyncio.current_task().uncancel()
        publication.result()
        from cleo.runtime.task_usage import task_usage

        await emit({"type": "task-usage", "usage": await asyncio.to_thread(
            task_usage, self.store, manifest["id"],
        )})
        if result.status == "completed":
            await emit({"type": "done", "summary": (result.response or prompt)[:80]})
        else:
            from cleo.harnesses.availability import display_execution_error

            detail = display_execution_error(
                result.error or tr("service.run_status_value", p0=result.status),
            )
            if detail not in state.get("reported_errors", set()):
                await emit({"type": "error", "message": detail})

    async def _sync_chat(self, agent: Any, manifest: dict[str, Any], status: str) -> None:
        state = await agent.deepagent.aget_state({"configurable": {"thread_id": manifest["id"]}})
        self.store.sync_langchain_messages(
            session_id=manifest["id"],
            space=manifest["space"],
            project=manifest["project"],
            messages=state.values.get("messages", []),
            provider="cleo",
            owner_type="user",
            cwd=manifest.get("cwd"),
            status=status,
            materialize=False,
        )
        self.runtime.append_recent_threads(manifest["id"], manifest["space"])

    async def _run_command(self, manifest: dict[str, Any], prompt: str, emit: Emit) -> None:
        command, _, argument = prompt.partition(" ")
        argument = argument.strip().strip("\"'")
        if manifest["space"] == "non_productivity":
            await self._run_chat_command(manifest, command, argument, emit)
        else:
            await self._run_productivity_command(manifest, command, argument, emit)

    async def computer_owner(self, client_key: str) -> str | None:
        """Purpose: Map a harness session's computer MCP server to its Cleo task.

        Input: Random per-session key. Output: Owning thread id, or None when unknown.
        """
        if self._adapter_instance is None or not isinstance(client_key, str):
            return None
        owner = getattr(self._adapter_instance, "computer_owner", None)
        handle = owner(client_key) if callable(owner) else None
        if handle is None:
            return None
        for thread_id, session in self._productivity_sessions.items():
            if getattr(session, "id", None) == handle:
                return thread_id
        return handle

    async def computer_scope(self, thread_id: str) -> dict:
        """Purpose: Report the workspace a computer task may upload from. Output: cwd/title."""
        manifest = self.store.load_manifest(thread_id)
        return {"cwd": str(manifest.get("cwd") or ""), "title": str(manifest.get("title") or "")}

    async def computer_host(self, op: str, arguments: dict | None = None) -> dict:
        """Purpose: Run one validated local-desktop action for the desktop broker.

        Input: Operation and physical-coordinate arguments. Output: Observation or baseline.
        Only the Electron broker calls this, after target, authorization and screenshot checks.
        """
        from cleo.computer.host import HostError, controller

        try:
            return await controller().run(str(op), arguments if isinstance(arguments, dict) else {})
        except HostError as exc:
            raise ValueError(str(exc)) from exc

    async def computer_host_stop(self, reason: str = "stop") -> dict:
        """Purpose: Cancel local input and release keys/buttons Cleo pressed. Output: report."""
        from cleo.computer.host import controller

        return await controller().stop(str(reason))

    async def _computer_command(self, manifest: dict, prompt: str, emit: Emit) -> str | None:
        """Purpose: Dispatch a desktop task directly to the selected conversation model.

        Input: Current task, slash command and UI sink. Output: task prompt or usage notice.
        """
        from cleo.integrations.computer import read_settings

        argument = prompt.removeprefix("/computeruse").strip()
        if not argument:
            await self._notice(emit, tr(
                "service.computer_use",
            ), tr("service.enter_your_task_after_computeruse_for_example_co"))
            return None
        settings = read_settings(Path(self.settings.PROFILE_DIR).with_name("computer-use.json"))
        target = (
            tr("service.custom_computer_tools_are_configured_inspect_the") if settings.command else
            tr("service.call_computer_tools_first_to_inspect_this_task_s"))
        return (tr("projection.use_computer_tools_and_computer_call_to_complete") + target +
                tr("service.take_a_screenshot_before_each_action_coordinates") + argument)

    async def _run_chat_command(
        self,
        manifest: dict[str, Any],
        command: str,
        argument: str,
        emit: Emit,
    ) -> None:
        from cleo.desktop.commands import CHAT, CommandContext

        await CHAT.run(CommandContext(self, manifest, command, argument, emit))

    async def _run_productivity_command(
        self,
        manifest: dict[str, Any],
        command: str,
        argument: str,
        emit: Emit,
    ) -> None:
        from cleo.desktop.commands import PRODUCTIVITY, CommandContext

        session = await self._ensure_productivity_session(manifest)
        adapter = self._adapter()
        await PRODUCTIVITY.run(CommandContext(
            self, manifest, command, argument, emit, session=session, adapter=adapter,
        ))

    async def _projects(self, manifests: list[dict[str, Any]]) -> list[dict[str, Any]]:
        candidates: dict[str, tuple[str, str, str]] = {}
        root_path = str(self.settings.active_directory_profile.root_path)
        for manifest in manifests:
            if self._is_removed_project(manifest):
                continue
            space = ui_space(manifest["space"])
            name = str(manifest["project"])
            raw_path = manifest.get("cwd")
            if not raw_path:
                continue
            path = str(raw_path)
            candidates[project_id(manifest["space"], name)] = (space, name, path)

        if not self.runtime.is_project_removed("non_productivity", "general"):
            candidates[project_id("non_productivity", "general")] = (
                "chat",
                "general",
                root_path,
            )
        for memory_space in ("non_productivity", "productivity"):
            for name in self.runtime.projects_for(memory_space):
                if self.runtime.is_project_removed(memory_space, name):
                    continue
                path = self.runtime.project_path(memory_space, name)
                if path is not None:
                    candidates[project_id(memory_space, name)] = (
                        ui_space(memory_space),
                        name,
                        path,
                    )
        # The general development project always exists, like chat's, and binds no user folder:
        # it is assigned last so an old registration or session under that name cannot redirect it.
        candidates[project_id("productivity", GENERAL_PROJECT)] = (
            "productivity",
            GENERAL_PROJECT,
            self._general_workspace(),
        )

        self._project_paths = {
            identifier: path for identifier, (_space, _name, path) in candidates.items()
        }
        # One Git status per project folder, read side by side rather than one after another.
        folders = sorted({path for space, name, path in candidates.values()
                          if space == "productivity" and name != GENERAL_PROJECT})
        statuses = dict(zip(folders, await asyncio.gather(
            *(asyncio.to_thread(inspect_git_status, folder) for folder in folders)), strict=True))
        return project_list(candidates, statuses.get)

    @staticmethod
    def _has_chat_history(events: list[dict[str, Any]]) -> bool:
        return any(item.get("type") == "message" for item in timeline_from_events(events))

    def _chat_backup_candidates(self) -> list[dict[str, Any]]:
        backup_root = self.settings.MEMORY_DIR.parent / "backups"
        if not backup_root.is_dir():
            return []

        current_history_ids: set[str] = set()
        restored_source_ids: set[str] = set()
        for row in self.store.list_sessions(space="non_productivity"):
            session_id = str(row["id"])
            try:
                manifest = self.store.load_manifest(session_id)
                events = self.store.read_events(session_id)
            except (FileNotFoundError, OSError, ValueError):
                continue
            if self._has_chat_history(events):
                current_history_ids.add(session_id)
            for tag in manifest.get("tags") or []:
                if isinstance(tag, str) and tag.startswith("restored-backup:"):
                    restored_source_ids.add(tag.removeprefix("restored-backup:"))

        pattern = (
            "memory-reset-*/memory/non_productivity/projects/"
            "*/sessions/*/events.jsonl"
        )
        paths = list(backup_root.glob(pattern))
        paths.sort(key=lambda path: path.stat().st_mtime_ns, reverse=True)
        candidates: list[dict[str, Any]] = []
        seen_source_ids: set[str] = set()
        for path in paths:
            source_id = path.parent.name
            if (
                source_id in seen_source_ids
                or source_id in current_history_ids
                or source_id in restored_source_ids
            ):
                continue
            try:
                events = load_events(path)
            except (OSError, ValueError):
                continue
            if not self._has_chat_history(events):
                continue
            seen_source_ids.add(source_id)
            candidates.append(
                {
                    "source_id": source_id,
                    "project": path.parent.parent.parent.name,
                    "events": events,
                }
            )
        return candidates

    def _local_skills(self, manifest: dict[str, Any]):
        """Purpose: Match the skill catalog to this thread's actual harness.

        Input: Existing session manifest, read only.
        Output: Transient local skill entries for supported development sessions.
        """
        from cleo.desktop.skills import discover_skills

        if manifest["space"] != "productivity":
            return []
        kind = self._session_provider_type(manifest)
        harness = {"codex_sdk": "codex", "claude_sdk": "claude"}.get(kind, "")
        return discover_skills(harness, manifest.get("cwd") or ".", PRODUCTIVITY_COMMANDS)

    async def _thread(
        self,
        manifest: dict[str, Any],
        *,
        events: list[dict[str, Any]] | None = None,
        include_history: bool = True,
        preview: dict[str, Any] | None = None,
    ) -> dict[str, Any]:
        """Purpose: One conversation as the desktop shows it.

        Input: its manifest. ``include_history=False`` makes a sidebar row from ``preview`` (the
        latest index page, read without a rebuild): no steer recovery and nothing else that reads
        the history index in full; those happen when the conversation is opened.
        Output: the thread view. Neither form reads the whole event log: what the task has
        consumed is ``load_task_usage``.
        """
        if events is None:
            events = (await asyncio.to_thread(TimelineIndex(self.store, manifest).recent_events)
                      if include_history else [])
        if include_history:
            page = await self.load_timeline(thread_id=manifest["id"], limit=80)
        else:
            page = preview if preview is not None else await asyncio.to_thread(
                TimelineIndex(self.store, manifest).page, limit=1, rebuild=False)
        changes = []
        if include_history and manifest["space"] == "productivity" and manifest.get("cwd"):
            diff = await asyncio.to_thread(read_git_diff, manifest["cwd"])
            changes = (
                latest_turn_changes(events)
                if diff is None
                else changes_from_diff(diff)
            )
        runtime = self._runtime_profile(manifest, detail=include_history)
        timings, timing_error = await self._timing_summaries(
            session_id=manifest["id"], kind="reply", limit=1,
        )
        # Undo is offered in the open conversation; a sidebar row does not run Git for it (#162).
        can_undo = await asyncio.to_thread(self._can_undo, manifest) if include_history else False
        thread_id = manifest["id"]
        # A subtask delegated by subtask routing, and a workflow node's session, runs inside the
        # run of the conversation that started it, not in the desktop's run registry: it is
        # running while its own session says so and some ancestor's run is live (routing nests a
        # few levels deep). The run stays the ancestor's: such a session has no run id of its own.
        running = self._runs.is_running(thread_id) or bool(
            (manifest.get("routing_task_id") or manifest.get("workflow_session"))
            and manifest.get("status") == "running"
            and self._ancestor_run_live(manifest)
        )
        active_run_id = self._runs.run_id(thread_id)
        steer_ready = self._runs.steer_ready(thread_id)
        pending_approvals = self._runs.pending_approvals(thread_id)
        editable_turn_ids = (
            await asyncio.to_thread(TimelineIndex(self.store, manifest).editable_turns)
            if include_history and self._rewindable(manifest) else []
        )
        result = thread_view(
            manifest,
            page=page,
            events=events,
            include_history=include_history,
            running=running,
            active_run_id=active_run_id,
            steer_ready=steer_ready,
            pending_approvals=pending_approvals,
            runtime=runtime,
            timing=timings[0] if timings else None,
            timing_error=timing_error,
            can_undo=can_undo,
            editable_turn_ids=editable_turn_ids,
            pending_questions=await self.get_pending_questions(thread_id=thread_id),
            changes=changes,
            # Skills are searched from the open conversation's composer; a sidebar row has none.
            skills=([skill.entry() for skill in self._local_skills(manifest)]
                    if include_history else None),
        )
        return result

    def _ancestor_run_live(self, manifest: dict[str, Any], depth: int = 8) -> bool:
        """Purpose: Whether any conversation above a delegated subtask has a live desktop run.

        Input: the subtask's manifest. Output: True when a parent, grandparent, ... (bounded) is
        running in the desktop's run registry; missing or unreadable manifests end the walk.
        """
        parent_id = manifest.get("parent_session_id")
        seen: set[str] = set()
        while parent_id and depth > 0 and parent_id not in seen:
            if self._runs.is_running(parent_id):
                return True
            seen.add(parent_id)
            depth -= 1
            try:
                parent_id = self.store.load_manifest(parent_id).get("parent_session_id")
            except (OSError, ValueError, KeyError):
                return False
        return False

    @staticmethod
    def _can_undo(manifest: dict) -> bool:
        """Purpose: Show project undo only for a completed, unshared Git change.

        Input: Session manifest. Output: Whether the saved turn changed Git trees. The answer
        compares commits, which never change, so it is kept per checkpoint for the process.
        """
        checkpoint = manifest.get("undo_checkpoint")
        if not isinstance(checkpoint, dict) or manifest.get("undo_checkpoint_shared"):
            return False
        from cleo.integrations.git import git_checkpoint_has_changes

        key = tuple(str(checkpoint.get(field)) for field in (
            "repo_root", "before_index", "before_worktree", "after_index", "after_worktree"))
        # Only a finished checkpoint names all its commits; an unfinished one is not kept.
        finished = bool(checkpoint.get("after_index") and checkpoint.get("after_worktree"))
        if finished and key in _UNDO_CHANGES:
            return _UNDO_CHANGES[key]
        try:
            changed = git_checkpoint_has_changes(checkpoint)
        except (OSError, RuntimeError, ValueError):
            return False  # Not kept: the objects may be readable again later.
        if finished:
            if len(_UNDO_CHANGES) >= UNDO_CHANGES_KEPT:
                _UNDO_CHANGES.pop(next(iter(_UNDO_CHANGES)))
            _UNDO_CHANGES[key] = changed
        return changed

    @staticmethod
    def _validate_service_tier(capabilities: frozenset[Capability], value: Any) -> None:
        if (Capability.SERVICE_TIER not in capabilities
                or value not in ("default", "fast", "ultrafast")):
            raise ValueError(tr("service.speed_tiers_support_only_codex_standard_or_fast"))

    def _runtime_profile(
        self, manifest: dict[str, Any] | None, *, detail: bool = True,
    ) -> dict[str, Any]:
        """Purpose: The model, permissions and limits a conversation runs with.

        Input: its manifest (None for an unsent chat). ``detail=False`` is for sidebar rows: it
        leaves out the harness-switch status, which only the open conversation shows.
        Output: the runtime profile the desktop renders.
        """
        from cleo.desktop.runtime_permissions import default_permissions
        from cleo.runtime.context_capacity import context_capacity

        if manifest is None or manifest.get("space") == "non_productivity":
            options = (
                manifest.get("runtime_options")
                if manifest is not None and isinstance(manifest.get("runtime_options"), dict)
                else {}
            )
            profile_id = str(options.get("agent_profile") or self._active_agent_profile_id())
            profile = self._agent_profiles().get(profile_id)
            snapshot = options.get("chat_profile") or {
                "provider": getattr(profile, "provider", "cleo"),
                "model": getattr(profile, "model", tr("service.connection_removed")),
                "backend": getattr(profile, "backend", "api"),
                "max_tokens": getattr(profile, "max_tokens", 0),
            }
            return {
                "profileId": profile_id,
                "routingMode": self._routing_mode(manifest),
                "provider": snapshot["provider"],
                "model": snapshot["model"],
                "models": [item.model for item in self._agent_profiles().values()],
                "effort": "high",
                "access": str(self.settings.active_shell_profile.sandbox_root),
                "approval": (
                    tr("service.official_runtime_and_cleo_tool_policy")
                    if snapshot.get("backend", "api") != "api" else tr("service.cleo_tool_policy")
                ),
                "contextWindow": context_capacity(
                    self.settings, snapshot["model"], snapshot.get("backend", "api")),
                "editable": False,
                "supportsQuestions": False,
                "steerMode": "boundary",
            }
        provider = str(manifest.get("provider") or self.settings.productivity.default_provider)
        provider_type = self._session_provider_type(manifest)
        provider_settings = (
            self.settings.productivity.providers.get(provider)
            if manifest["id"] in self._productivity_sessions
            else self._productivity_provider(provider)
        )
        if provider_settings is not None and provider_settings.type != provider_type:
            provider_settings = None
        default_model = provider_settings.model if provider_settings is not None else None
        defaults = provider_settings.options if provider_settings is not None else None
        options = (
            manifest.get("runtime_options")
            if isinstance(manifest.get("runtime_options"), dict)
            else {}
        )
        model = str(options.get("model") or default_model or "default")
        capabilities = self._session_capabilities(manifest)
        permissions = default_permissions(defaults, provider_type)
        permission_preset = self._routing_permission_setting(manifest)
        return {
            "provider": provider,
            "routingMode": self._routing_mode(manifest),
            "model": model,
            "models": list(
                dict.fromkeys(
                    [model, default_model] if default_model else [model]
                )
            ),
            "effort": str(options["effort"]) if options.get("effort") else None,
            "serviceTier": options.get("service_tier")
            if Capability.SERVICE_TIER in capabilities else None,
            "supportsFastMode": Capability.SERVICE_TIER in capabilities,
            "access": str(options.get("sandbox") or permissions["access"]),
            "approval": str(options.get("approval_mode") or permissions["approval"]),
            "contextWindow": context_capacity(self.settings, model, provider_type, provider),
            "handoffStatus": self._handoff_status(manifest) if detail else None,
            "editable": True,
            "supportsQuestions": Capability.QUESTIONS in capabilities,
            "settingsRevision": manifest.get("runtime_settings_revision", 0),
            "steerMode": self._steer_mode(manifest),
            "permissionOptions": self._permission_options(manifest, provider_type),
            **({"routingPermissionPreset": permission_preset}
               if permission_preset != "inherit" else {}),
            "pendingPermissions": self._pending_permissions_profile(manifest),
        }

    def _handoff_status(self, manifest: dict[str, Any]) -> str | None:
        """Purpose: Where the latest harness switch stands, read from the timeline index.

        Input: the conversation's manifest. Output: prepared, submitted, completed or None. The
        index holds every event, so this decodes the few switch events instead of the whole log;
        a conversation whose history cannot be indexed reports no switch.
        """
        from cleo.harnesses.context import handoff_status

        try:
            return handoff_status(TimelineIndex(self.store, manifest).handoff_events())
        except (OSError, ValueError, sqlite3.Error):
            return None

    def _routing_permission_setting(self, manifest):
        """Purpose: Describe the user-selected route-wide execution preset.

        Input: Session manifest. Output: Current configured preset, or legacy inheritance.
        """
        from cleo.routing.models import RoutingSettings, execution_mode, load_policy

        config_path = getattr(self.settings, "PROFILE_DIR", None)
        policy = (load_policy(Path(config_path).with_name("routing.json"))
                  if config_path else RoutingSettings())
        return policy.permission_preset if execution_mode(policy, manifest) == "auto" else "inherit"

    async def _apply_routing_permissions(self, manifest, *, run_id=None):
        """Purpose: Snapshot user authorization before any main or worker execution.

        Input: Idle/reserved session and optional run ID. Output: Native options and turn preset.
        """
        from cleo.routing.permissions import native_permissions

        preset = self._routing_permission_setting(manifest)
        if self._routing_mode(manifest) != "auto":
            return
        if preset != "inherit" and manifest["space"] == "productivity":
            await self._ensure_productivity_session(manifest)
            await self._adapter().update_session_options(
                manifest["id"], **native_permissions(self._session_provider_type(manifest), preset),
            )
            pending = manifest.get("pending_runtime_permissions")
            if pending and self.store.load_manifest(manifest["id"]).get(
                "pending_runtime_permissions",
            ) == pending:
                self._runtime_revision(manifest["id"], pending_runtime_permissions=None)
        if run_id is not None:
            self.store.update_manifest(
                manifest["id"], routing_permission_run_id=run_id, routing_permission_preset=preset,
            )

    def _routing_mode(self, manifest):
        """Purpose: Describe session execution selection. Output: host-owned manual/auto mode."""
        from cleo.routing.models import RoutingSettings, execution_mode, load_policy

        config_path = getattr(self.settings, "PROFILE_DIR", None)
        policy = (load_policy(Path(config_path).with_name("routing.json"))
                  if config_path else RoutingSettings())
        return execution_mode(policy, manifest)

    def _validate_routing_mode(self, mode):
        """Purpose: Reject unsupported or disabled automatic execution. Input: requested mode."""
        from cleo.routing.models import load_policy

        if mode not in {"manual", "auto"}:
            raise ValueError("执行模式必须为指定 harness 或子任务路由。")
        if mode == "auto" and not load_policy(
            Path(self.settings.PROFILE_DIR).with_name("routing.json"),
        ).enabled:
            raise ValueError("请先在设置中配置并开启子任务路由。")

    @staticmethod
    def _capabilities(provider_type: str | None) -> frozenset[Capability]:
        """Purpose: What a configured harness type can do (declared by its provider)."""
        from cleo.integrations.harnesses.factory import provider_capabilities

        return provider_capabilities(provider_type)

    def _session_capabilities(self, manifest: dict[str, Any]) -> frozenset[Capability]:
        if manifest["id"] in self._productivity_sessions:
            return self._adapter().session_capabilities(manifest["id"])
        return self._capabilities(self._productivity_provider(manifest["provider"]).type)

    def _session_provider_type(self, manifest: dict[str, Any]) -> str:
        if manifest["id"] in self._productivity_sessions:
            return self._adapter().session_provider_type(manifest["id"])
        return self._productivity_provider(manifest["provider"]).type

    def _permission_options(self, manifest, provider_type):
        """Purpose: Project native session restrictions into the permission selector.

        Input: Manifest and provider configuration. Output: Presets and advanced choices.
        """
        from cleo.desktop.runtime_permissions import permission_choices

        support = {}
        if manifest["id"] in self._productivity_sessions:
            describe = getattr(self._adapter(), "permission_capabilities", None)
            if callable(describe):
                support = describe(manifest["id"])
        return permission_choices(provider_type, support=support)

    @staticmethod
    def _pending_permissions_profile(manifest):
        pending = manifest.get("pending_runtime_permissions")
        if not pending:
            return None
        options = pending["options"]
        return {
            "provider": pending["provider"],
            "access": options.get("sandbox"), "approval": options.get("approval_mode"),
        }

    def _agent_profiles(self) -> dict[str, Any]:
        registry = getattr(getattr(self.settings, "profiles", None), "agents", None)
        if isinstance(registry, dict) and registry:
            return registry
        return {self._active_agent_profile_id(): self.settings.active_agent_profile}

    def _active_agent_profile_id(self) -> str:
        active = getattr(getattr(self.settings, "active_profiles", None), "agent", None)
        return str(active or "active")

    def _agent_profile(self, profile_id: str) -> Any:
        profile = self._agent_profiles().get(profile_id)
        if profile is None:
            raise ValueError(f"Unknown non-productivity model profile: {profile_id}")
        return profile

    def _chat_profile(self, manifest: dict[str, Any]) -> Any:
        if (manifest.get("runtime_options") or {}).get("chat_profile"):
            from cleo.agents.profiles import session_profile

            return session_profile(self.settings, manifest)
        options = (
            manifest.get("runtime_options")
            if isinstance(manifest.get("runtime_options"), dict)
            else {}
        )
        return self._agent_profile(
            str(options.get("agent_profile") or self._active_agent_profile_id())
        )

    @staticmethod
    def _configured_harness_model(
        identifier: str,
        default_model: str | None,
        *,
        default_effort: str | None = None,
        supported_efforts: tuple[str, ...] = (),
    ) -> HarnessModel:
        return HarnessModel(
            id=identifier,
            display_name=identifier,
            description="Configured in harnesses.json",
            is_default=identifier == default_model,
            default_effort=default_effort,
            supported_efforts=supported_efforts,
        )

    @staticmethod
    def _harness_model(model: HarnessModel) -> dict[str, Any]:
        return {
            "id": model.id,
            "label": model.display_name,
            "description": model.description,
            "isDefault": model.is_default,
            "defaultEffort": model.default_effort,
            "supportedEfforts": list(model.supported_efforts),
            **({"serviceTiers": [
                {"id": tier.id, "label": tier.label, "description": tier.description}
                for tier in model.service_tiers
            ]} if model.service_tiers is not None else {}),
        }

    async def _adopt_productivity_session(
        self, session: Any, *, effort: str | None = None, service_tier: str | None = None,
    ) -> Any:
        """Initialize a returned harness route before publishing it to desktop callers."""
        adapter = self._adapter()
        try:
            manifest = self.store.load_manifest(session.id)
            await self._enable_desktop_approvals(session.id, str(manifest["provider"]))
            if effort is not None:
                await adapter.update_session_options(session.id, effort=effort)
            if service_tier is not None:
                await adapter.update_session_options(session.id, service_tier=service_tier)
        except BaseException:
            await adapter.close(session.id)
            raise
        self._productivity_sessions[session.id] = session
        return session

    def _handoff_state(self, name: str) -> set[str]:
        """Purpose: Task sets of the single-writer handoff (#210), made on first use.

        ``unsettled``: sessions opened and not yet checked against their saved history by a read
        made while holding the writer. ``broken``: sessions whose connection broke and that
        could not be closed yet. ``detached``: sessions whose harness took a message without
        answering and may still be running it; they are kept until that turn has ended.
        ``named``: tasks whose current run carries an id its caller chose (an operation).
        """
        return self.__dict__.setdefault(f"_handoff_{name}", set())

    def _operation_delivered(self, thread_id: str, run_id: str) -> None:
        """Purpose: Remember that an operation (the window's run id) reached the harness.

        Replaying the same id later is answered ``already-delivered`` and sends nothing (#210).
        """
        known = [item for item in self.store.load_manifest(thread_id).get(
            "delivered_operations") or () if item != run_id]
        self.store.update_manifest(
            thread_id, delivered_operations=[*known, run_id][-SETTLED_DELIVERY_RECORDS:])

    async def _read_detached(self, manifest: dict[str, Any]) -> dict[str, Any] | None:
        """Purpose: Follow a turn the harness took without answering.

        Reads through the session's own process and fills the task's log with what the turn
        produced. Output: the sync result, whose ``running`` tells whether the turn is still
        in progress; None when the read failed, which counts as running: the process is not
        stopped on a guess. The mark is forgotten once the turn has ended.
        """
        try:
            history = await self._adapter().sync_native_history(
                str(manifest["provider"]), manifest["id"], authoritative=True)
        except Exception as exc:
            self._debug(f"Reading a detached turn of {manifest['id']} failed: {exc}")
            return None
        if not history.get("running"):
            self._handoff_state("detached").discard(manifest["id"])
        return history

    async def _close_broken(self, thread_id: str) -> None:
        """Purpose: Close a session whose connection broke; it is forgotten only once closed."""
        await self._adapter().close(thread_id)
        self._productivity_sessions.pop(thread_id, None)
        self._handoff_state("broken").discard(thread_id)

    async def _ensure_productivity_session(self, manifest: dict[str, Any]) -> Any:
        """Purpose: The task's live harness session, opening (resuming) it when needed.

        Concurrent callers, such as a background ``prepare_thread`` and the send it prepared
        for, share one open; a failed open is not kept, so the next caller tries again.
        """
        if manifest["id"] in self._handoff_state("broken"):
            await self._close_broken(manifest["id"])
        existing = self._productivity_sessions.get(manifest["id"])
        if existing is not None:
            return existing
        opening = self._session_openings.get(manifest["id"])
        if opening is None:
            opening = asyncio.ensure_future(self._open_productivity_session(manifest))
            self._session_openings[manifest["id"]] = opening
            opening.add_done_callback(
                lambda _done, key=manifest["id"]: self._session_openings.pop(key, None))
        return await asyncio.shield(opening)

    async def prepare_thread(self, *, thread_id: str) -> dict[str, bool]:
        """Purpose: Open a development task's harness session while the user writes.

        Input: The task. Output: whether an open is under way; it returns at once. Resuming a
        harness starts its process and Cleo's MCP servers (several seconds), which otherwise
        all wait behind the first message after a restart (#183). A failure here is dropped;
        the send that follows opens the session again and reports it.

        This holds for Codex too: the send is not the first call to the harness. Writing a
        message therefore takes the session's writer; a session opened here and not used is
        let go when the window goes to the back or after it stays idle (#210).
        """
        manifest = self.store.load_manifest(thread_id)
        if manifest["space"] != "productivity" or self._runs.is_running(thread_id):
            return {"preparing": False}
        if thread_id in self._productivity_sessions or thread_id in self._session_openings:
            return {"preparing": True}
        task = asyncio.create_task(self._ensure_productivity_session(manifest))
        self._background.add(task)

        def settled(done: asyncio.Task) -> None:
            self._background.discard(done)
            if not done.cancelled() and done.exception() is None:
                self._schedule_release(thread_id)

        task.add_done_callback(settled)
        return {"preparing": True}

    async def sync_native_history(self, *, thread_id: str) -> dict[str, Any]:
        """Purpose: Bring in turns another client ran in this task's native session (#210).

        Input: the task. Output: ``{"imported": n}``. Reads the saved history only, so it never
        takes the session from the client using it; nothing happens while this task runs here.
        A read failure reports ``imported: 0`` with its ``error``, and the task stays as it is.
        """
        manifest = self.store.load_manifest(thread_id)
        if (thread_id in self._handoff_state("detached")
                and self._runs.unfinished(thread_id) is None):
            # A turn left to the harness is read through the session's own process.
            history = await self._read_detached(manifest)
            if history is None:
                return {"imported": 0}
            return {"imported": history["imported"] + history["completed"],
                    "unconfirmed": history["unconfirmed"]}
        if (manifest["space"] != "productivity" or not manifest.get("native_session_id")
                # Holding the session's only writer, Cleo knows every turn in it.
                or thread_id in self._productivity_sessions
                or manifest.get("workflow_session") or self._runs.unfinished(thread_id) is not None
                or self._runs.is_switching(thread_id)
                or Capability.HISTORY_SYNC not in self._session_capabilities(manifest)):
            return {"imported": 0}
        try:
            result = await self._adapter().sync_native_history(
                str(manifest["provider"]), thread_id,
            )
        except Exception as exc:
            self._debug(f"Native history sync failed for {thread_id}: {exc}")
            return {"imported": 0, "error": str(exc)}
        # ``imported`` counts every turn the conversation gained or completed.
        return {"imported": result["imported"] + result["completed"],
                "unconfirmed": result["unconfirmed"]}

    async def release_idle_sessions(self) -> dict[str, list]:
        """Purpose: Let go of single-writer harness sessions nobody is using here (#210).

        Called when the Cleo window loses focus. Output: the tasks ``released`` and those whose
        close ``failed`` (with the error; they stay open and are tried again). A session that is
        running, saving, switching or waiting on an answer is kept; a released one is opened
        again when the user next writes or sends, with its saved options, history and native id
        unchanged. A session still opening for a message being written is waited for and let go
        with the others: left alone it would stay held while the window is in the back.
        """
        openings = list(self._session_openings.values())
        if openings:
            await asyncio.wait(openings)
        released, failed = [], []
        for thread_id in list(self._productivity_sessions):
            try:
                if await self._release_if_idle(thread_id):
                    released.append(thread_id)
            except Exception as exc:
                # The session stays open and is offered again on the next release.
                failed.append({"threadId": thread_id, "error": str(exc)})
        return {"released": released, "failed": failed}

    def _schedule_release(self, thread_id: str) -> None:
        """Purpose: Release the task's single-writer session after it stays idle a while."""
        timers = getattr(self, "_release_timers", None)
        if timers is None:
            return
        previous = timers.pop(thread_id, None)
        if previous is not None:
            previous.cancel()
        if self._closed_for_release or thread_id not in self._productivity_sessions:
            return

        async def later() -> None:
            await asyncio.sleep(IDLE_RELEASE_SECONDS)
            if self._release_timers.get(thread_id) is task:
                self._release_timers.pop(thread_id, None)
            try:
                await self._release_if_idle(thread_id)
            except Exception as exc:
                self._debug(f"Releasing the harness session of {thread_id} failed: {exc}")

        task = asyncio.create_task(later())
        self._release_timers[thread_id] = task
        self._background.add(task)
        task.add_done_callback(self._background.discard)

    async def _release_if_idle(self, thread_id: str) -> bool:
        if thread_id not in self._productivity_sessions:
            return False
        try:
            manifest = self.store.load_manifest(thread_id)
        except (OSError, ValueError, KeyError):
            return False
        if (manifest.get("space") != "productivity" or manifest.get("workflow_session")
                or Capability.SINGLE_WRITER not in self._session_capabilities(manifest)):
            return False
        async with self._runtime_lock(thread_id):
            if (thread_id not in self._productivity_sessions
                    or self._runs.unfinished(thread_id) is not None
                    or self._runs.is_switching(thread_id) or thread_id in self._session_openings):
                return False
            adapter = self._adapter()
            pending = getattr(adapter, "pending_questions", None)
            try:
                if callable(pending) and pending(thread_id):
                    return False
            except (KeyError, ValueError):
                pass
            if thread_id in self._handoff_state("detached"):
                history = await self._read_detached(manifest)
                if history is None or history.get("running"):
                    # The harness is still running a turn it took: closing would end it.
                    return False
            # Forget the session only once it is closed: a failed close leaves it here, still
            # holding the writer, for the next release to try again.
            await adapter.close(thread_id)
            self._productivity_sessions.pop(thread_id, None)
            self._handoff_state("broken").discard(thread_id)
        return True

    def _backfill_last_query(self) -> None:
        """Purpose: Date conversations from before #248 by their last message, off the event loop.

        Their event logs can be large, so the first screen orders them by ``updated_at`` and the
        next workspace load by what this wrote.
        """
        if self._last_query_backfilled:
            return
        self._last_query_backfilled = True

        def backfill() -> None:
            try:
                self.store.backfill_last_query()
            except Exception as exc:  # the order is cosmetic; it is tried again next launch
                self._debug(f"Sidebar order backfill failed: {exc}")

        task = asyncio.create_task(asyncio.to_thread(backfill))
        self._background.add(task)
        task.add_done_callback(self._background.discard)

    async def _note_query(self, thread_id: str, emit: Emit) -> None:
        """Purpose: The user sent this conversation a message: it goes to the top of the sidebar.

        Input: the conversation and its run's event sink. Output: None; a ``queried`` event
        carries the time to the window, which moves the conversation for commands it cannot
        tell apart itself (a skill or ``/create-workflow`` is a message, ``/rename`` is not).
        """
        manifest = await asyncio.to_thread(self.store.mark_queried, thread_id)
        await emit({"type": "queried", "lastQueryAt": last_query_ms(manifest)})

    def _warm_harnesses(self) -> None:
        """Purpose: Import the enabled harness providers in a worker thread after first paint.

        The first screen no longer imports them; without this the first message or model list
        would wait for the SDK imports (seconds) instead (#183).
        """
        if self._harnesses_warmed:
            return
        self._harnesses_warmed = True
        modules = {
            "codex_sdk": "cleo.integrations.harnesses.codex",
            "claude_sdk": "cleo.integrations.harnesses.claude",
            "acp": "cleo.integrations.harnesses.acp",
            "antigravity_sdk": "cleo.integrations.harnesses.antigravity",
        }
        wanted = sorted({modules[provider.type] for provider in task_providers(
            self.settings.productivity).values() if provider.enabled and provider.type in modules})

        def load() -> None:
            import importlib

            for name in (*wanted, "cleo.integrations.harnesses.factory"):
                try:
                    importlib.import_module(name)
                except Exception:
                    pass

        task = asyncio.create_task(asyncio.to_thread(load))
        self._background.add(task)
        task.add_done_callback(self._background.discard)

    async def _open_productivity_session(self, manifest: dict[str, Any]) -> Any:
        from cleo.harnesses.handoff import pending_handoff

        events = self.store.read_events(manifest["id"])
        if pending_handoff(events, str(manifest["provider"])):
            async def prepare(implementation, session_id):
                await self._prepare_harness(
                    manifest, str(manifest["provider"]), implementation, session_id,
                    (manifest.get("runtime_options") or {}).get("effort"),
                )

            session = await self._adapter().restore_session(manifest["id"], prepare=prepare)
            self._productivity_sessions[manifest["id"]] = session
            self._handoff_state("unsettled").add(manifest["id"])
            return session
        native_id = manifest.get("native_session_id")
        if not native_id:
            raise ValueError(tr(
                "service.session_value_has_no_native_provider_session_id",
                p0=manifest['id'],
            ))
        session = await self._adapter().resume_session(
            str(manifest["provider"]),
            str(native_id),
            project_path=str(manifest.get("cwd") or "."),
            model=self._runtime_profile(manifest)["model"],
            project=str(manifest["project"]),
        )
        session = await self._adopt_productivity_session(session)
        self._handoff_state("unsettled").add(manifest["id"])
        return session

    async def _enable_desktop_approvals(self, session_id: str, provider: str) -> None:
        enable_questions = getattr(self._adapter(), "enable_questions", None)
        if enable_questions is not None:
            await enable_questions(session_id)
        if Capability.USER_APPROVALS not in self._adapter().session_capabilities(session_id):
            return
        await self._adapter().enable_user_approvals(session_id)

    def _productivity_provider(self, name: str) -> Any:
        """Purpose: Resolve configured or built-in task settings without writing defaults.

        Input: Stable provider name. Output: Existing configuration or runtime-only preset.
        Raises ValueError for a name that is neither configured nor a built-in preset.
        """
        try:
            return self.settings.productivity.provider(name)
        except KeyError:
            presets = task_providers(self.settings.productivity)
        if name not in presets:
            raise ValueError(tr("service.development_task_harness_not_found_value_add_it", p0=name))
        return presets[name]

    def _adapter(self) -> Any:
        if self._adapter_instance is None:
            from cleo.integrations.harnesses.factory import build_agent_adapter

            self._adapter_instance = build_agent_adapter(
                self.settings.active_directory_profile.root_path,
                self.settings.productivity.model_copy(update={
                    "providers": task_providers(self.settings.productivity),
                }),
                session_store=self.store,
                computer_config_path=Path(self.settings.PROFILE_DIR).with_name("computer-use.json"),
                source_config_path=Path(self.settings.PROFILE_DIR).with_name("memory-sources.json"),
            )
        return self._adapter_instance

    def _new_agent(self, **kwargs: Any) -> Any:
        if self._agent_factory is None:
            from cleo.agents import Agent

            self._agent_factory = Agent
        return self._agent_factory(session_store=self.store, **kwargs)

    def _activate(self, manifest: dict[str, Any]) -> None:
        self.runtime.update_current_space(str(manifest["space"]))
        if manifest.get("cwd"):
            self.runtime.register_project(
                str(manifest["space"]), str(manifest["project"]), str(manifest["cwd"])
            )
        else:
            self.runtime.update_current_project(str(manifest["project"]))
        self.runtime.update_current_thread_id(str(manifest["id"]))
        self.runtime.append_recent_threads(str(manifest["id"]), str(manifest["space"]))

    def _is_removed_project(self, manifest: dict[str, Any]) -> bool:
        space = str(manifest.get("space") or "")
        return space in {"non_productivity", "productivity"} and self.runtime.is_project_removed(
            space, str(manifest.get("project") or "")
        )

    def _manifest_project_path(self, manifest: dict[str, Any]) -> str:
        path = manifest.get("cwd") or self.runtime.project_path(
            str(manifest["space"]), str(manifest["project"])
        )
        if (
            path is None
            and manifest["space"] == "non_productivity"
            and manifest["project"] == "general"
        ):
            path = str(self.settings.active_directory_profile.root_path)
        if path is None or not Path(path).is_dir():
            raise ValueError(
                tr(
                    "service.project_value_has_no_valid_working_directory_ope",
                    p0=manifest['project'],
                )
            )
        return str(Path(path).resolve())

    async def _session_list(self, space: str, emit: Emit) -> None:
        rows = self.store.list_sessions(space=space)
        detail = (
            "\n".join(
                f"{row['id']} · {row.get('title') or 'untitled'} · {row['project']}"
                for row in rows[:50]
            )
            or tr("service.no_sessions_yet")
        )
        await self._notice(emit, "Sessions", detail)

    @staticmethod
    async def _notice(
        emit: Emit,
        title: str,
        detail: str,
        tone: str = "info",
    ) -> None:
        await emit(
            {
                "type": "upsert-item",
                "item": {
                    "id": f"notice-{secrets.token_hex(4)}",
                    "type": "notice",
                    "tone": tone,
                    "title": title,
                    "detail": detail,
                },
            }
        )
        await emit({"type": "done", "summary": title})

    @staticmethod
    def _memory_entry(entry: dict[str, Any]) -> dict[str, Any]:
        scope = "preference" if entry["category"] == "preference" else "project"
        source = f"{entry['space']}/{entry['project']}"
        return {
            "id": entry["id"],
            "scope": scope,
            "title": entry["title"],
            "content": entry["content"],
            "source": source,
            "updatedAt": relative_time(entry["updated_at"]),
        }

    @staticmethod
    async def _chat_attachment(item: dict[str, Any]) -> dict[str, str]:
        path = Path(str(item.get("path") or "")).expanduser()
        if not path.is_absolute():
            raise ValueError("Desktop attachments require an absolute local file path.")

        def read_attachment() -> tuple[Path, bytes]:
            resolved = path.resolve(strict=True)
            if not resolved.is_file():
                raise ValueError(f"Attachment is not a file: {resolved.name}")
            size = resolved.stat().st_size
            if size > MAX_CHAT_ATTACHMENT_BYTES:
                raise ValueError(f"Attachment exceeds 50 MB: {resolved.name}")
            return resolved, resolved.read_bytes()

        resolved, data = await asyncio.to_thread(read_attachment)
        mime_type = str(
            item.get("mimeType")
            or mimetypes.guess_type(resolved.name)[0]
            or "application/octet-stream"
        )
        return {
            "name": str(item.get("name") or resolved.name),
            "base64": base64.b64encode(data).decode("ascii"),
            "mime_type": mime_type,
        }

    @staticmethod
    def _debug(message: str) -> None:
        if os.environ.get("CLEO_DESKTOP_DEBUG") == "1":
            sys.stderr.write(f"[cleo-service] {message}\n")
            sys.stderr.flush()
