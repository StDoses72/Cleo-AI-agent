"""Desktop archive groups. Forks have a parent too, but are independent conversations."""

from __future__ import annotations

import asyncio
import logging
from collections import Counter, defaultdict
from collections.abc import Iterator
from contextlib import contextmanager
from typing import TYPE_CHECKING, Any

from cleo.desktop.presenters import ui_space, visible_title
from cleo.desktop.projection import project_id
from cleo.harnesses.service import AgentService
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
        self._reserved: set[tuple[str, str]] = set()
        self._writers: Counter[tuple[str, str]] = Counter()

    @contextmanager
    def writing_project(self, space: str, name: str) -> Iterator[None]:
        """Hold a destination through asynchronous creation or move, including adoption."""
        key = space, name
        if key in self._reserved:
            raise ValueError(tr("service.project_archive_busy"))
        if self.project_hidden(space, name):
            raise ValueError(tr("service.restore_before_opening"))
        self._writers[key] += 1
        try:
            yield
        finally:
            self._writers[key] -= 1
            if not self._writers[key]:
                del self._writers[key]

    @contextmanager
    def _reserve_project(self, space: str, name: str) -> Iterator[None]:
        key = space, name
        if self._writers[key]:
            raise ValueError(tr("service.project_archive_busy"))
        self._reserved.add(key)
        try:
            yield
        finally:
            self._reserved.remove(key)

    def reconcile(self) -> None:
        """In v0.17.1 /archive only changed the root. Adopt its delegated subtree."""
        store = self.service.store
        rows = store.list_sessions(space="productivity")
        children = defaultdict(list)
        pending = []
        for row in rows:
            if row.get("parent_session_id"):
                children[row["parent_session_id"]].append(row)
            if row["status"] == "archived":
                pending.append(row["id"])
        while pending:
            parent = pending.pop()
            for row in children[parent]:
                if row["status"] == "archived":
                    continue
                key = row["id"]
                try:
                    if task_parent(store.load_manifest(key)) != parent:
                        continue
                    owner = store.load_manifest(parent).get("archive_owner") or f"thread:{parent}"
                    set_archived(store, key, True, owner=owner)
                    pending.append(key)
                except Exception:
                    logging.getLogger(__name__).exception("Could not archive legacy child %s", key)

    @property
    def projects(self) -> dict[str, dict[str, str]]:
        runtime = getattr(self.service, "runtime", None)
        return {"productivity": getattr(runtime, "archived_projects", {}).get("productivity", {})}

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
        rows = store.list_sessions(space="productivity", status="archived")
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
            title = visible_title(manifest.get("title")) or tr("presenters.new_task")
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

    def _restore_group(self, group: list[dict], rows: list[dict], owner: str) -> list[dict]:
        """Defer a subtree until both its parent and its project can be visible."""
        archived = {row["id"] for row in rows if row["status"] == "archived"}
        projects = {(space, name): f"project:{space}:{name}:{stamp}"
                    for space, names in self.projects.items() for name, stamp in names.items()}
        active_owners = set(projects.values()) | {f"thread:{key}" for key in archived}
        eligible = {}
        children = defaultdict(list)
        for item in group:
            previous = item.get("archive_owner")
            parent = task_parent(item)
            # An undo in another project may have left this child waiting. Never
            # include an independently archived task whose own archive is still active.
            deferred = parent and previous and previous not in active_owners
            legacy = previous is None and owner.startswith("thread:")
            if previous != owner and not (deferred or legacy):
                continue
            if projects.get((item["space"], item["project"])) not in (None, owner):
                continue
            eligible[item["id"]] = item
            children[parent].append(item["id"])

        blocked = list(archived - eligible.keys())
        while blocked:
            for child in children.get(blocked.pop(), ()):
                if eligible.pop(child, None):
                    blocked.append(child)
        return list(eligible.values())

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
            owner = root.get("archive_owner") or f"thread:{thread_id}"
            if not archived:
                group = self._restore_group(group, rows, owner)
            await self._change(group, archived, owner=owner,
                               command_id=thread_id if command else None)

    async def project(self, key: str, archived: bool) -> None:
        prefix, _, name = key.partition(":")
        if prefix != "productivity" or not name:
            raise ValueError(tr("service.invalid_project_id"))
        space = prefix
        async with self._lock:
            with self._reserve_project(space, name):
                await self._project(space, name, archived)

    async def _project(self, space: str, name: str, archived: bool) -> None:
        runtime = self.service.runtime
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
        stamp = now_iso() if archived else self.projects[space][name]
        owner = f"project:{space}:{name}:{stamp}"
        group = self.group(roots, rows)
        if not archived:
            group = self._restore_group(group, rows, owner)
        await self._change(group, archived, owner=owner, project=(space, name),
                           archived_at=stamp if archived else None)

    async def _change(self, group: list[dict], archived: bool,
                      *, owner: str, command_id: str | None = None,
                      archived_at: str | None = None,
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
                    await self._apply(item, archived, owner)
                    changed.append(item)
            if archived:
                for item in changed:
                    if (item["id"] == service.runtime.current_thread_id
                            or item["id"] in service.runtime.recent_threads[item["space"]]):
                        service.runtime.forget_thread(item["id"], item["space"])
            if project:
                service.runtime.set_project_archive(*project, archived_at)
        except (Exception, asyncio.CancelledError):
            # A provider can fail halfway through a group. Undo completed operations.
            for item in reversed(changed):
                try:
                    # Roll back through the same provider path, including local-only archives.
                    state = service.store.load_manifest(item["id"]) if archived else item
                    await self._apply(state, not archived, item.get("archive_owner"))
                except Exception as error:
                    service._debug(f"Archive rollback failed for {item['id']}: {error}")
            raise
        finally:
            self.changing.clear()

    async def _apply(self, item: dict, archived: bool, owner: str | None) -> None:
        service, key = self.service, item["id"]
        async with service._runtime_lock(key):
            native = False
            if item.get("native_archived") is not False and (
                item.get("native_session_id") or key in service._productivity_sessions
            ):
                adapter = service._adapter()
                if isinstance(adapter, AgentService):
                    # The harness service commits status, owner and native result together.
                    if archived:
                        await adapter.archive_session(key, owner=owner)
                    else:
                        await adapter.unarchive_session(key)
                    service._productivity_sessions.pop(key, None)
                    return
                method = getattr(adapter, "archive_session" if archived else "unarchive_session",
                                 None)
                if method:
                    native = await method(key) is not False
                elif key in service._productivity_sessions:
                    await adapter.close(key)
                service._productivity_sessions.pop(key, None)
            set_archived(service.store, key, archived, owner=owner, native=native)
