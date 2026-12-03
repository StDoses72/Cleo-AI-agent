"""Measured attempts and overlapping spans, isolated from model and memory evidence."""

from __future__ import annotations

import asyncio
import json
import logging
import sqlite3
import time
import uuid
from contextlib import asynccontextmanager, closing, contextmanager
from contextvars import ContextVar
from datetime import UTC, datetime
from pathlib import Path

from cleo.i18n import get_language, tr

log = logging.getLogger(__name__)
# What a failure keeps of its message: one line, without credentials (#163).
_REASON_LIMIT = 240
current_timing = ContextVar("current_timing", default=None)
_parent = ContextVar("timing_parent", default=None)


def _stamp():
    return datetime.now(UTC).isoformat()


def _labelled(label):
    """Purpose: A label as stored. Input: text, or the same text in every interface language
    (``tr_all``). Output: the text in the current language, and the languages when given."""
    if isinstance(label, dict):
        return label.get(get_language()) or label.get("en") or next(iter(label.values()), ""), label
    return label, None


def failure_reason(message):
    """Purpose: What a timing record may show of an error. Input: a message.
    Output: its first line, credentials redacted, at most ``_REASON_LIMIT`` characters."""
    from cleo.memory.compaction import _redact_text

    line = next((part.strip() for part in str(message or "").splitlines() if part.strip()), "")
    line = _redact_text(line)
    return line if len(line) <= _REASON_LIMIT else line[:_REASON_LIMIT - 1] + "…"


class TimingStore:
    def __init__(self, memory_root):
        self.path = Path(memory_root) / ".timings-v1.sqlite3"

    def _connect(self):
        if self.path.is_symlink():
            raise OSError(tr("timing.timing_records_cannot_be_linked_files"))
        self.path.parent.mkdir(parents=True, exist_ok=True)
        db = sqlite3.connect(self.path, timeout=2)
        try:
            version = db.execute("PRAGMA user_version").fetchone()[0]
            if version not in {0, 1}:
                raise sqlite3.DatabaseError(tr(
                    "timing.this_version_of_timing_records_cannot_be_read",
                ))
            if version == 1:
                return db
            db.executescript("""
                CREATE TABLE IF NOT EXISTS attempts (
                    id TEXT PRIMARY KEY, session_id TEXT NOT NULL, kind TEXT NOT NULL,
                    turn_id TEXT, created_at TEXT NOT NULL, summary TEXT NOT NULL);
                CREATE INDEX IF NOT EXISTS attempt_session ON attempts(session_id,kind,turn_id);
                CREATE INDEX IF NOT EXISTS attempt_recent ON attempts(kind,created_at);
                CREATE TABLE IF NOT EXISTS spans (
                    attempt_id TEXT NOT NULL, id TEXT NOT NULL, ordinal INTEGER NOT NULL,
                    body TEXT NOT NULL, PRIMARY KEY(attempt_id,id));
                PRAGMA user_version=1;
            """)
        except sqlite3.Error:
            db.close()
            raise
        return db

    def save(self, summary, spans):
        with closing(self._connect()) as db, db:
            db.execute("INSERT OR REPLACE INTO attempts VALUES (?,?,?,?,?,?)", (
                summary["id"], summary["sessionId"], summary["kind"], summary["turnId"],
                summary["createdAt"], json.dumps(summary, ensure_ascii=False),
            ))
            db.executemany("INSERT OR REPLACE INTO spans VALUES (?,?,?,?)", [
                (summary["id"], span["id"], span["ordinal"], json.dumps(span, ensure_ascii=False))
                for span in spans
            ])

    @staticmethod
    def _summary(raw):
        result = json.loads(raw)
        # Never extrapolate work from wall time after a process stopped reporting.
        if result["status"] == "running":
            age = (datetime.now(UTC) - datetime.fromisoformat(result["updatedAt"])).total_seconds()
            if age > 15:
                result["status"] = "unconfirmed"
        return result

    def summaries(self, *, session_id=None, kind=None, turn_ids=None, limit=30):
        if not self.path.exists() or turn_ids == []:
            return []
        where, values = [], []
        for key, value in (("session_id", session_id), ("kind", kind)):
            if value is not None:
                where.append(f"{key}=?")
                values.append(value)
        if turn_ids is not None:
            where.append("turn_id IN (" + ",".join("?" for _ in turn_ids) + ")")
            values.extend(turn_ids)
        values.append(limit)
        with closing(self._connect()) as db:
            return [self._summary(row[0]) for row in db.execute(
                "SELECT summary FROM attempts " + ("WHERE " + " AND ".join(where) if where else "")
                + " ORDER BY created_at DESC LIMIT ?", values,
            )]

    def detail(self, identifier):
        if not self.path.exists():
            raise ValueError(tr("timing.this_timing_record_was_not_found"))
        with closing(self._connect()) as db:
            row = db.execute("SELECT summary FROM attempts WHERE id=?", (identifier,)).fetchone()
            if row is None:
                raise ValueError(tr("timing.this_timing_record_was_not_found"))
            summary = self._summary(row[0])
            spans = [json.loads(row[0]) for row in db.execute(
                "SELECT body FROM spans WHERE attempt_id=? ORDER BY ordinal", (identifier,),
            )]
            attempts = [self._summary(row[0]) for row in db.execute(
                "SELECT summary FROM attempts WHERE session_id=? AND kind=? "
                "AND (kind='dream' OR (turn_id IS NOT NULL AND turn_id IS ?) OR id=?) "
                "ORDER BY created_at",
                (summary["sessionId"], summary["kind"], summary["turnId"], identifier),
            )]
            return {**summary, "spans": spans, "attempts": attempts,
                    "accumulatedMs": sum(attempt["elapsedMs"] for attempt in attempts)}


class TimingRecorder:
    def __init__(self, store, *, session_id, space, project, kind,
                 emit=None, clock=time.perf_counter):
        self.store, self.emit, self.clock = store, emit, clock
        self.started = clock()
        self.summary = {
            "id": uuid.uuid4().hex, "sessionId": session_id, "space": space, "project": project,
            "kind": kind, "turnId": None, "createdAt": _stamp(), "status": "running",
            "unavailable": [], "persistenceError": None,
        }
        self.spans, self.dirty = {}, set()
        self.phase_id = None
        # ms between the user's click and this attempt's start, when the window reported it.
        self.lead_ms = None
        self.stopped = asyncio.Event()
        self.writer = asyncio.Lock()
        self.elapsed = None

    def start(self, label, *, category="stage", parent=None):
        identifier = uuid.uuid4().hex
        text, labels = _labelled(label)
        self.spans[identifier] = {
            "id": identifier, "ordinal": len(self.spans), "label": text, "category": category,
            "parentId": parent if parent is not None else _parent.get() or self.phase_id,
            "started": self.clock(), "status": "running",
            # The label in each interface language: the window shows it in its own (#163).
            **({"labels": labels} if labels else {}),
        }
        self.dirty.add(identifier)
        return identifier

    def relabel(self, identifier, label):
        span = self.spans.get(identifier)
        if span is not None:
            text, labels = _labelled(label)
            span["label"] = text
            span.pop("labels", None)
            if labels:
                span["labels"] = labels
            self.dirty.add(identifier)

    def unavailable(self, label):
        """Record a stage this attempt cannot time. Input: label (text or ``tr_all``)."""
        text, labels = _labelled(label)
        self.summary["unavailable"] = [*self.summary.get("unavailable", []), text]
        if labels:
            self.summary["unavailableLabels"] = [*self.summary.get("unavailableLabels", []), labels]

    def fail(self, reason, *, kind="error"):
        """Purpose: Say where and why the attempt failed, once (#163).

        Input: the message to keep (``failure_reason`` trims it) and its kind (an exception's
        class name, or "error" for a reported error). Output: the failure, with the stage that
        was running, and the attempt marked failed; the backend log line names the attempt's id.
        """
        if self.summary.get("failure"):
            return self.summary["failure"]
        running = [span for span in self.spans.values() if span["status"] == "running"]
        current = running[-1] if running else None
        failure = {
            "kind": kind, "reason": failure_reason(reason),
            "spanId": current["id"] if current else None,
            "stage": current["label"] if current else None,
            **({"stageLabels": current["labels"]} if current and current.get("labels") else {}),
        }
        self.summary["failure"] = failure
        self.summary["status"] = "failed"
        log.warning("%s attempt %s failed at %s: %s %s", self.summary["kind"],
                    self.summary["id"], failure["stage"], kind, failure["reason"])
        return failure

    def end(self, identifier, status="completed"):
        span = self.spans.get(identifier)
        if span is not None and span["status"] == "running":
            span["elapsedMs"] = max(0, (self.clock() - span["started"]) * 1000)
            span["status"] = status
            self.dirty.add(identifier)

    def mark(self, name):
        """Record when a named point of the attempt was first reached, in ms from its start.

        Marks split one send (#183): ``sessionReady`` (the harness session is open),
        ``handedOff`` (Cleo hands the message to the harness), ``accepted`` (the harness
        acknowledged it) and ``firstEvent`` (the first reply event). A repeat keeps the first.
        """
        marks = self.summary.get("marks") or {}
        if name not in marks:
            value = round(max(0, (self.clock() - self.started) * 1000), 1)
            # A new dict: a snapshot being saved in a worker thread may hold the old one.
            self.summary["marks"] = {**marks, name: value}
            if self.lead_ms is not None:
                self.summary["fromClick"] = {**(self.summary.get("fromClick") or {}),
                                             name: round(self.lead_ms + value, 1)}

    def phase(self, label, *, previous_status="completed"):
        self.end(self.phase_id, previous_status)
        self.phase_id = None
        if label is not None:
            self.phase_id = self.start(label)

    def snapshot(self):
        now = self.clock()
        active = [span for span in self.spans.values() if span["status"] == "running"]
        summary = {**self.summary, "updatedAt": _stamp(),
                   "elapsedMs": self.elapsed if self.elapsed is not None
                   else max(0, (now - self.started) * 1000),
                   "phase": active[-1]["label"] if active else None,
                   "phaseLabels": active[-1].get("labels") if active else None}
        dirty, self.dirty = self.dirty | {span["id"] for span in active}, set()
        spans = [{key: value for key, value in self.spans[identifier].items() if key != "started"}
                 | {"elapsedMs": self.spans[identifier].get(
                     "elapsedMs", max(0, (now - self.spans[identifier]["started"]) * 1000),
                 )} for identifier in dirty]
        return summary, spans

    async def flush(self):
        async with self.writer:
            summary, spans = self.snapshot()
            summary["persistenceError"] = None
            try:
                await asyncio.to_thread(self.store.save, summary, spans)
            except (OSError, sqlite3.Error) as error:
                self.dirty.update(span["id"] for span in spans)
                self.summary["persistenceError"] = tr("timing.timing_records_could_not_be_saved")
                summary["persistenceError"] = self.summary["persistenceError"]
                log.warning("Timing persistence failed: %s", error)
            else:
                self.summary["persistenceError"] = None
            if self.emit is not None:
                try:
                    await self.emit(summary)
                except Exception:
                    # Diagnostics are best effort at the UI/network boundary.
                    log.warning("Timing update could not reach the UI", exc_info=True)

    async def tick(self):
        while not self.stopped.is_set():
            await self.flush()
            try:
                await asyncio.wait_for(self.stopped.wait(), timeout=1)
            except TimeoutError:
                pass

    async def finish(self, status):
        self.elapsed = max(0, (self.clock() - self.started) * 1000)
        self.summary["status"] = status
        for identifier in self.spans:
            self.end(identifier, status if status in {"failed", "cancelled"} else "completed")
        self.stopped.set()


@asynccontextmanager
async def measure(memory_root, **kwargs):
    recorder = TimingRecorder(TimingStore(memory_root), **kwargs)
    token = current_timing.set(recorder)
    parent_token = _parent.set(None)
    ticker = asyncio.create_task(recorder.tick())
    status = "completed"
    try:
        yield recorder
        status = recorder.summary["status"] if recorder.summary["status"] != "running" else status
    except asyncio.CancelledError:
        status = "cancelled"
        raise
    except BaseException as error:
        status = "failed"
        recorder.fail(str(error) or type(error).__name__, kind=type(error).__name__)
        raise
    finally:
        await recorder.finish(status)
        # Drain an in-flight snapshot before writing final state; never cancel a file write.
        async def finish():
            await ticker
            await recorder.flush()
        saving = asyncio.create_task(finish())
        try:
            await asyncio.shield(saving)
        except asyncio.CancelledError:
            await saving
            raise
        finally:
            current_timing.reset(token)
            _parent.reset(parent_token)


@contextmanager
def stage(label, *, category="stage"):
    recorder = current_timing.get()
    if recorder is None:
        yield
        return
    identifier = recorder.start(label, category=category)
    token = _parent.set(identifier)
    status = "completed"
    try:
        yield
    except asyncio.CancelledError:
        status = "cancelled"
        raise
    except BaseException:
        status = "failed"
        raise
    finally:
        recorder.end(identifier, status)
        _parent.reset(token)


def phase(label, *, previous_status="completed"):
    recorder = current_timing.get()
    if recorder is not None:
        recorder.phase(label, previous_status=previous_status)


def mark(name):
    recorder = current_timing.get()
    if recorder is not None:
        recorder.mark(name)
