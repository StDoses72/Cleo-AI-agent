"""Desktop archive groups. Forks have a parent too, but are independent conversations."""

from __future__ import annotations

import asyncio
from collections import defaultdict
from typing import TYPE_CHECKING, Any

from cleo.desktop.presenters import ui_space, visible_title
from cleo.desktop.projection import project_id
from cleo.i18n import tr
from cleo.sessions.archive import set_archived
from cleo.sessions.event_log import now_iso

if TYPE_CHECKING:
    from cleo.desktop.service import DesktopService


def task_parent(manifest: dict) -> str | None:
    if manifest.get("routing_task_id") or manifest.get("workflow_session"):
        return manifest.get("parent_session_id")
    return None


class Archive:
    def __init__(self, service: DesktopService) -> None:
        self.service = service
        self.changing: set[str] = set()
        self._lock = asyncio.Lock()

    @property
    def projects(self) -> dict[str, dict[str, str]]:
        runtime = getattr(self.service, "runtime", None)
        return getattr(runtime, "archived_projects", {})

    def project_hidden(self, space: str, name: str) -> bool:
        return name in self.projects.get(space, {})

    def hidden(self, manifest: dict) -> bool:
        return manifest.get("status") == "archived" or self.project_hidden(
            manifest["space"], manifest["project"])

    def check_open(self, manifest: dict) -> None:
        if manifest["id"] in self.changing or self.hidden(manifest):
            raise ValueError(tr("service.restore_before_opening"))

    def items(self) -> dict[str, list[dict[str, Any]]]:
        """Only show the outermost recoverable items, so undo never leaves an orphan."""
        projects, threads = [], []
        for space, names in self.projects.items():
            for name, date in names.items():
                key = project_id(space, name)
                projects.append(dict(id=key, space=ui_space(space), title=name,
                                     project=name, projectId=key, archivedAt=date))
        store = self.service.store
        rows = store.list_sessions(status="archived")
        archived = {row["id"] for row in rows}
        for row in rows:
            space, name = row["space"], row["project"]
            if self.project_hidden(space, name) or self.service._is_removed_project(row):
                continue
            try:
                manifest = store.load_manifest(row["id"])
            except (OSError, ValueError):
                continue
            if task_parent(manifest) in archived:
                continue
            title = visible_title(manifest.get("title")) or tr(
                "presenters.new_chat" if space == "non_productivity" else "presenters.new_task")
            threads.append(dict(id=row["id"], space=ui_space(space), title=title,
                                project=name, projectId=project_id(space, name),
                                archivedAt=manifest.get("archived_at") or row["updated_at"]))
        for group in (projects, threads):
            group.sort(key=lambda item: item["archivedAt"], reverse=True)
        return {"projects": projects, "threads": threads}

    def group(self, roots: list[str], rows: list[dict]) -> list[dict]:
        """Follow ownership across projects, including nested delegates and workflow nodes."""
        children = defaultdict(list)
        for row in rows:
            if row.get("parent_session_id"):
                children[row["parent_session_id"]].append(row["id"])
        store = self.service.store
        group = {}
        pending = [store.load_manifest(key) for key in roots]
        while pending:
            manifest = pending.pop()
            key = manifest["id"]
            if key in group:
                continue
            group[key] = manifest
            for child_id in children[key]:
                if child_id in group:
                    continue
                child = store.load_manifest(child_id)
                if task_parent(child) == key:
                    pending.append(child)
        return list(group.values())

    async def thread(self, thread_id: str, archived: bool, *, command: bool = False) -> None:
        async with self._lock:
            store = self.service.store
            root = store.load_manifest(thread_id)
            rows = store.list_sessions()
            parent = task_parent(root)
            if self.project_hidden(root["space"], root["project"]) or (
                parent and any(row["id"] == parent and row["status"] == "archived" for row in rows)
            ):
                raise ValueError(tr("service.restore_before_opening"))
            group = self.group([thread_id], rows)
            await self._change(group, archived, command_id=thread_id if command else None)

    async def project(self, key: str, archived: bool) -> None:
        prefix, _, name = key.partition(":")
        if prefix not in {"chat", "productivity"} or not name:
            raise ValueError(tr("service.invalid_project_id"))
        space = "non_productivity" if prefix == "chat" else "productivity"
        runtime = self.service.runtime
        async with self._lock:
            rows = self.service.store.list_sessions()
            roots = [row["id"] for row in rows
                     if row["space"] == space and row["project"] == name]
            if runtime.is_project_removed(space, name) or (
                not roots and name != "general" and not runtime.project_path(space, name)
                and not self.project_hidden(space, name)
            ):
                raise ValueError(tr("service.project_not_found_value", p0=name))
            if self.project_hidden(space, name) == archived:
                return
            await self._change(self.group(roots, rows), archived, project=(space, name))

    async def _change(self, group: list[dict], archived: bool,
                      *, command_id: str | None = None,
                      project: tuple[str, str] | None = None) -> None:
        service = self.service
        runs = service._runs
        changed = []
        self.changing.update(item["id"] for item in group)
        try:
            # Validate the entire group before closing a single route. /archive itself
            # occupies its thread's turn slot, but cannot bypass a pending decision.
            for item in group:
                key = item["id"]
                workflow_id = item.get("workflow_run_id")
                workflow = service._workflow_runs.load(workflow_id) if workflow_id else None
                if ((runs.is_running(key) and key != command_id) or runs.is_switching(key)
                        or key in service._handoff_state("detached")
                        or key in service._session_openings
                        or item["status"] in {"running", "waiting_for_approval",
                                              "waiting_for_question"}
                        or (workflow and workflow.get("status") in {"waiting", "running"})
                        or runs.pending_approvals(key)
                        or (key in service._productivity_sessions
                            and await service.get_pending_questions(thread_id=key))):
                    raise ValueError(tr("service.archive_busy"))
            for item in group:
                if (item["status"] == "archived") != archived:
                    await self._apply(item, archived)
                    changed.append(item)
            if archived:
                for item in changed:
                    if (item["id"] == service.runtime.current_thread_id
                            or item["id"] in service.runtime.recent_threads[item["space"]]):
                        service.runtime.forget_thread(item["id"], item["space"])
            if project:
                service.runtime.set_project_archive(*project, now_iso() if archived else None)
        except (Exception, asyncio.CancelledError):
            # A provider can fail halfway through a group. Undo completed operations.
            for item in reversed(changed):
                try:
                    await self._apply(item, not archived)
                except Exception as error:
                    service._debug(f"Archive rollback failed for {item['id']}: {error}")
            raise
        finally:
            self.changing.clear()

    async def _apply(self, item: dict, archived: bool) -> None:
        service, key = self.service, item["id"]
        async with service._runtime_lock(key):
            if item["space"] == "productivity":
                adapter = service._adapter()
                method = getattr(adapter, "archive_session" if archived else "unarchive_session",
                                 None)
                if method:
                    await method(key)
                elif key in service._productivity_sessions:
                    await adapter.close(key)
                service._productivity_sessions.pop(key, None)
            else:
                service._chat.forget(key)
            # Chat and local-only adapters have no provider archive operation.
            set_archived(service.store, key, archived)
