"""Rebuildable desktop projection index over authoritative append-only session logs."""

from __future__ import annotations

import base64
import io
import json
import sqlite3
import uuid
from contextlib import closing

from cleo.desktop.projection import timeline_from_events
from cleo.harnesses.handoff import DELIVERED_EVENT, SWITCH_EVENT
from cleo.i18n import get_language, language_context, tr
from cleo.memory.paths import events_path
from cleo.sessions.rewind import REWIND_EVENT

PAGE_SIZE = 80
PREVIEW_CHARS = 32768
PAGE_BYTES = 512 * 1024
# The version stored in every cached index. A different stored version makes the index rebuild from
# the whole event log, here and in every other program version that shares the data: an earlier
# program rebuilds everything it lists the moment it starts, which is how a rollback after v0.13.0
# (version 14) ran past the version switch's 90-second startup check on a large history.
# Bump it only when rows written by the previous projection are wrong for this code. A change that
# only adds optional fields (exit codes, memory context) keeps the number: older conversations show
# the new fields from their next turn on.
PROJECTION_VERSION = 13
# Listing conversations rebuilds an index only when its log is at most this large; anything bigger
# waits until the conversation is opened. Small logs keep exact summaries and totals, and the
# worst case for a full sidebar stays a few megabytes.
DEFER_REBUILD_BYTES = 64 * 1024
# A harness switch hands history to a new native session, which cannot rewind across it.
HANDOFF_BOUNDARIES = (SWITCH_EVENT, DELIVERED_EVENT, "cleo/handoff_submitted")


def _json(value):
    return json.dumps(value, ensure_ascii=False, separators=(",", ":"))


class TimelineIndex:
    """Incrementally project new events; page logical items with stable indexed positions."""

    def __init__(self, store, manifest):
        self.store = store
        self.source = events_path(
            store.memory_root, manifest["space"], manifest["project"], manifest["id"]
        )
        self.path = self.source.with_name(".desktop-timeline-v1.sqlite3")
        self.session_id = manifest["id"]
        self.native = bool(manifest.get("native_history"))

    def _connect(self):
        if self.native:
            return self._open_database()
        self.path.parent.mkdir(parents=True, exist_ok=True)
        if self.path.is_symlink():
            raise ValueError(tr("timeline.the_history_index_cannot_be_a_linked_file"))
        try:
            return self._open_database()
        except sqlite3.DatabaseError as exc:
            if getattr(exc, "sqlite_errorcode", None) not in {
                sqlite3.SQLITE_CORRUPT,
                sqlite3.SQLITE_NOTADB,
            }:
                raise
            self.path.unlink(missing_ok=True)
            return self._open_database()

    def _open_database(self):
        db = sqlite3.connect(":memory:" if self.native else self.path, timeout=30)
        db.row_factory = sqlite3.Row
        try:
            db.executescript("""
            CREATE TABLE IF NOT EXISTS metadata (id INTEGER PRIMARY KEY, value TEXT NOT NULL);
            CREATE TABLE IF NOT EXISTS items (
                position INTEGER PRIMARY KEY, id TEXT UNIQUE NOT NULL,
                turn_id TEXT NOT NULL, body TEXT NOT NULL, preview TEXT NOT NULL);
            CREATE INDEX IF NOT EXISTS items_turn ON items(turn_id);
            CREATE TABLE IF NOT EXISTS turns (id TEXT PRIMARY KEY, answered INTEGER NOT NULL);
            CREATE TABLE IF NOT EXISTS relations (
                turn_id TEXT, kind TEXT, alias TEXT, item_id TEXT,
                PRIMARY KEY(turn_id,kind,alias));
            CREATE TABLE IF NOT EXISTS events (
                offset INTEGER PRIMARY KEY, type TEXT NOT NULL, body TEXT NOT NULL);
            CREATE INDEX IF NOT EXISTS events_type ON events(type, offset);
            """)
        except sqlite3.DatabaseError:
            db.close()
            raise
        return db

    def _sync(self, db, *, rebuild=True):
        # One rebuild must use one language even if the setting changes during I/O.
        with language_context(get_language()):
            return self._sync_projection(db, rebuild)

    def _stream(self):
        if not self.native:
            return self.source.open("rb")
        return io.BytesIO(b"".join(
            _json(event).encode() + b"\n"
            for event in self.store.read_events(self.session_id)
        ))

    def _sync_projection(self, db, rebuild=True):
        db.execute("BEGIN IMMEDIATE")
        row = db.execute("SELECT value FROM metadata WHERE id=1").fetchone()
        old = json.loads(row[0]) if row else None
        try:
            info = self.source.stat()
        except FileNotFoundError:
            info = None
        signature = [info.st_dev, info.st_ino, info.st_size, info.st_mtime_ns] if info else None
        if (old and old.get("projection_version") == PROJECTION_VERSION
                and old.get("ui_language", "zh-CN") == get_language()
                and old["signature"] == signature):
            db.commit()
            return old
        reset = (
            old is None
            or old.get("projection_version") != PROJECTION_VERSION
            or old.get("ui_language", "zh-CN") != get_language()
            or signature is None
            or old["signature"] is None
            or signature[:2] != old["signature"][:2]
            or signature[2] <= old["signature"][2]
        )
        if reset and not rebuild and info is not None and info.st_size > DEFER_REBUILD_BYTES:
            # A rebuild reads the whole event log. Whoever only lists conversations gets what the
            # index already holds; the rebuild waits for a caller that opens this conversation.
            # (A small log is cheap to rebuild, so it takes the ordinary path below.)
            db.commit()
            kept = old if old and isinstance(old.get("total"), int) and old.get("epoch") else None
            return {
                "epoch": kept["epoch"] if kept else "",
                "offset": kept["offset"] if kept else 0,
                "total": kept["total"] if kept else 0,
                "turn_id": kept["turn_id"] if kept else "initial",
                "stale": True,
            }
        start = 0 if reset else old["offset"]
        epoch = uuid.uuid4().hex if reset else old["epoch"]
        if self.native:
            epoch = self.session_id
        if reset:
            for table in ("items", "events", "turns", "relations"):
                db.execute(f"DELETE FROM {table}")
        position = db.execute("SELECT coalesce(max(position),0) FROM items").fetchone()[0]
        turn_id = "initial" if reset else old["turn_id"]
        offset = start
        if info is not None:
            with self._stream() as stream:
                stream.seek(start)
                while line := stream.readline():
                    line_start = stream.tell() - len(line)
                    if not line.endswith(b"\n"):
                        break  # An append still in progress is read on the next refresh.
                    event = json.loads(line)
                    if (not isinstance(event, dict) or event.get("schema_version", 1) != 1
                            or type(event.get("seq")) is not int):
                        raise ValueError(tr(
                            "timeline.this_version_of_conversation_history_cannot_be_r",
                        ))
                    if event.get("type") == REWIND_EVENT:
                        position, turn_id = self._rewind(db, event, position, turn_id)
                        epoch = event["id"] if self.native else uuid.uuid4().hex
                        db.execute(
                            "INSERT INTO events VALUES (?,?,?)",
                            (line_start, REWIND_EVENT, _json(event)),
                        )
                        offset = stream.tell()
                        continue
                    changed = []
                    state = {"turn_id": turn_id, "changed": changed}
                    kinds = ("tools", "plans", "thoughts", "questions", "answers", "steers")
                    state.update(
                        {kind: _ProjectionMap(db, turn_id, kind, changed) for kind in kinds}
                    )
                    projected = timeline_from_events([event], state=state)
                    turn_id = state["turn_id"]
                    db.execute("INSERT OR IGNORE INTO turns VALUES (?,0)", (turn_id,))
                    for item in {item["id"]: item for item in projected}.values():
                        if item["type"] not in {"message", "question"} and not item[
                            "id"
                        ].startswith(item["turnId"] + ":"):
                            item["id"] = f"{item['turnId']}:{item['id']}"
                        if (item["type"] == "message" and item["role"] == "assistant"
                                and item["content"].strip()):
                            db.execute("UPDATE turns SET answered=1 WHERE id=?", (turn_id,))
                        saved = db.execute(
                            "SELECT position FROM items WHERE id=?", (item["id"],)
                        ).fetchone()
                        if saved is None:
                            position += 1
                        preview = dict(item)
                        for field in ("output", "command"):
                            value = preview.get(field)
                            if isinstance(value, str) and len(value) > PREVIEW_CHARS:
                                preview[field] = value[:PREVIEW_CHARS]
                                preview.setdefault("more", {})[field] = len(value)
                        db.execute(
                            "INSERT OR REPLACE INTO items VALUES (?,?,?,?,?)",
                            (
                                saved[0] if saved else position,
                                item["id"],
                                item["turnId"],
                                _json(item),
                                _json(preview),
                            ),
                        )
                    db.execute(
                        "INSERT INTO events VALUES (?,?,?)",
                        (line_start, str(event.get("type") or ""), _json(event)),
                    )
                    offset = stream.tell()
        meta = {
            "ui_language": get_language(),
            "projection_version": PROJECTION_VERSION,
            "signature": signature,
            "epoch": epoch,
            "turn_id": turn_id,
            "offset": offset,
            "total": position,
        }
        db.execute("INSERT OR REPLACE INTO metadata VALUES (1,?)", (_json(meta),))
        db.commit()
        return meta

    @staticmethod
    def _rewind(db, event, position, turn_id):
        """Purpose: Drop a rewound turn and every later item from the projection.

        Input: Open index, rewind event, current position and turn. Output: New position and turn.
        """
        target = (event.get("data") or {}).get("turn_id")
        row = db.execute("SELECT min(position) FROM items WHERE turn_id=?", (target,)).fetchone()
        if not row or row[0] is None:
            return position, turn_id
        turns = [value for (value,) in db.execute(
            "SELECT DISTINCT turn_id FROM items WHERE position>=?", (row[0],))]
        db.execute("DELETE FROM items WHERE position>=?", (row[0],))
        for value in turns:
            db.execute("DELETE FROM turns WHERE id=?", (value,))
            db.execute("DELETE FROM relations WHERE turn_id=?", (value,))
        db.execute("DELETE FROM relations WHERE item_id NOT IN (SELECT id FROM items)")
        last = db.execute("SELECT turn_id FROM items ORDER BY position DESC LIMIT 1").fetchone()
        return row[0] - 1, last[0] if last else "initial"

    def editable_turns(self):
        """Purpose: List visible user turns that the current native session can rewind.

        Input: None. Output: Turn IDs after the latest harness handoff, oldest first.
        """
        with closing(self._connect()) as db, db:
            self._sync(db)
            rows = db.execute(
                "SELECT type,json_extract(body,'$.id'),"
                "json_extract(body,'$.data.provider_event_type'),"
                "json_extract(body,'$.data.turn_id'),"
                "json_extract(body,'$.data.steer_id') IS NOT NULL "
                "OR json_extract(body,'$.data.steer_ids') IS NOT NULL "
                "FROM events WHERE type IN ('user_message','provider_event',?) ORDER BY offset",
                (REWIND_EVENT,),
            )
            turns = []
            for kind, event_id, provider_type, target, steered in rows:
                if kind == REWIND_EVENT:
                    if target in turns:
                        del turns[turns.index(target):]
                elif kind == "provider_event":
                    if provider_type in HANDOFF_BOUNDARIES:
                        turns.clear()
                elif event_id and not steered:
                    turns.append(event_id)
            return turns

    @staticmethod
    def _cursor(epoch, position):
        return base64.urlsafe_b64encode(_json([epoch, position]).encode()).decode().rstrip("=")

    @staticmethod
    def _position(cursor, epoch):
        try:
            decoded = base64.urlsafe_b64decode(cursor + "=" * (-len(cursor) % 4))
            version, position = json.loads(decoded)
        except (ValueError, TypeError, UnicodeError) as exc:
            raise ValueError(tr("timeline.invalid_history_cursor_jump_to_latest")) from exc
        if version != epoch or type(position) is not int or position < 0:
            raise ValueError(tr("timeline.history_changed_jump_to_latest_to_reload"))
        return position

    def page(self, *, cursor=None, direction="latest", limit=PAGE_SIZE, rebuild=True, position=None,
             lead=0):
        """Purpose: One page of logical items, newest first by default.

        Input: cursor, direction and size; ``rebuild=False`` is for callers that list many
        conversations: when the index of a large log would need a full rebuild they get its
        current rows and ``stale: True`` instead, so the cost stays bounded whatever the history
        size. New events are still appended either way. ``position`` stands in for the cursor of
        a ``before`` or ``after`` page: the item order to page from, for a reader who drags the
        scrollbar to a part of the history that is not loaded. An ``around`` page takes the item
        at order ``position`` whatever its size, then up to ``lead`` items before it and as many
        after it as the page's size allows: the reader who dropped the thumb there sees that item.
        Output: items with stable cursors and the totals to page further.
        """
        # A sidebar listing needs only the task title. Never scan native sessions at startup.
        if self.native and not rebuild:
            return {"items": [], "total": 0, "stale": True}
        if direction not in {"latest", "before", "after", "around"} or type(limit) is not int:
            raise ValueError(tr("timeline.invalid_history_pagination_parameters"))
        if position is not None and (
            direction == "latest" or type(position) is not int or position < 0
        ):
            raise ValueError(tr("timeline.invalid_history_pagination_parameters"))
        if type(lead) is not int or not 0 <= lead < limit:
            raise ValueError(tr("timeline.invalid_history_pagination_parameters"))
        if not 1 <= limit <= 100 or (
            direction != "latest" and position is None and not isinstance(cursor, str)
        ) or (direction == "around" and position is None):
            raise ValueError(tr("timeline.invalid_history_pagination_parameters"))
        with closing(self._connect()) as db, db:
            meta = self._sync(db, rebuild=rebuild)
            if direction == "latest":
                pivot = meta["total"] + 1
            elif direction == "around":
                pivot = max(1, min(position, meta["total"]))
            elif position is not None:
                pivot = min(position, meta["total"] + 1)
            else:
                pivot = self._position(cursor, meta["epoch"])
            query = (
                "SELECT position,preview,answered FROM items JOIN turns ON turns.id=items.turn_id "
                "WHERE position{}? ORDER BY position {} LIMIT ?"
            )
            size = 0

            def take(rows, into):
                """Rows in order while the page has room; the first row of a page always fits."""
                nonlocal size
                for row in rows:
                    length = len(row["preview"].encode())
                    if size and size + length > PAGE_BYTES:
                        return
                    item = json.loads(row["preview"])
                    item["turnHasAnswer"] = bool(row["answered"])
                    into.append((row["position"], item))
                    size += length

            if direction == "around":
                # The item asked for first, then the lead to scroll back into, then what follows.
                selected, earlier = [], []
                take(db.execute(query.format("=", "ASC"), (pivot, 1)), selected)
                if lead:
                    take(db.execute(query.format("<", "DESC"), (pivot, lead)), earlier)
                remaining = limit - len(selected) - len(earlier)
                take(db.execute(query.format(">", "ASC"), (pivot, remaining)), selected)
                selected = earlier[::-1] + selected
            else:
                operator, order = (">", "ASC") if direction == "after" else ("<", "DESC")
                selected = []
                take(db.execute(query.format(operator, order), (pivot, limit)), selected)
                if direction != "after":
                    selected.reverse()
            first = selected[0][0] if selected else (pivot if direction == "after" else 1)
            last = (
                selected[-1][0] if selected else (pivot if direction == "before" else meta["total"])
            )
            for position, item in selected:
                item["cursor"] = self._cursor(meta["epoch"], position)
                item["order"] = position
            return {
                "items": [item for _, item in selected],
                "total": meta["total"],
                "before": self._cursor(meta["epoch"], first),
                "after": self._cursor(meta["epoch"], last),
                "hasBefore": first > 1,
                "hasAfter": last < meta["total"],
                "revision": f"{meta['epoch']}:{meta['offset']}",
                **({"stale": True} if meta.get("stale") else {}),
            }

    def content(self, item_id, field, offset=0, limit=16384):
        if field not in {"content", "output", "command"} or type(offset) is not int or offset < 0:
            raise ValueError(tr("timeline.invalid_content_pagination_parameters"))
        if type(limit) is not int or not 1 <= limit <= 16384:
            raise ValueError(tr("timeline.invalid_content_pagination_parameters"))
        with closing(self._connect()) as db, db:
            self._sync(db)
            row = db.execute(
                "SELECT substr(json_extract(body,?),?,?),length(json_extract(body,?)) "
                "FROM items WHERE id=?",
                (f"$.{field}", offset + 1, limit, f"$.{field}", item_id),
            ).fetchone()
            if row is None or row[0] is None:
                raise ValueError(tr("timeline.this_historical_content_was_not_found_reload_it"))
            return {"text": row[0], "offset": offset, "next": offset + len(row[0]), "total": row[1]}

    def steer(self, request_id):
        with closing(self._connect()) as db, db:
            self._sync(db)
            row = db.execute(
                "SELECT body FROM events WHERE type='steer' "
                "AND json_extract(body,'$.data.payload.id')=? ORDER BY offset DESC LIMIT 1",
                (request_id,),
            ).fetchone()
            return json.loads(row[0])["data"]["payload"] if row else None

    def last_messages(self, turn_ids):
        if not turn_ids:
            return {}
        with closing(self._connect()) as db, db:
            self._sync(db)
            rows = db.execute(
                "SELECT turn_id,id FROM items WHERE turn_id IN ("
                + ",".join("?" for _ in turn_ids)
                + ") AND json_extract(body,'$.type')='message' "
                "ORDER BY json_extract(body,'$.role')='assistant',position", turn_ids,
            )
            return {row[0]: row[1] for row in rows}

    def steers(self, *, unresolved=False):
        with closing(self._connect()) as db, db:
            self._sync(db)
            rows = db.execute(
                "SELECT body FROM events WHERE offset IN (SELECT max(offset) FROM events "
                "WHERE type='steer' GROUP BY json_extract(body,'$.data.payload.id')) "
                "ORDER BY offset",
            )
            receipts = [json.loads(row[0])["data"]["payload"] for row in rows]
            return [receipt for receipt in receipts if not unresolved
                    or receipt["status"] in {"queued", "sending"} or receipt.get("retryable")]

    def handoff_events(self):
        """Purpose: This conversation's harness-switch events, oldest first, without a log read.

        Input: None. Output: the indexed switch, submitted and delivered events, in the shape
        ``cleo.harnesses.context.handoff_status`` takes. Rows are matched on the compact JSON
        the index stores, so only the few switch events are decoded.
        """
        with closing(self._connect()) as db, db:
            self._sync(db)
            rows = db.execute(
                "SELECT body FROM events WHERE type='provider_event' AND ("
                + " OR ".join("instr(body, ?) > 0" for _ in HANDOFF_BOUNDARIES)
                + ") ORDER BY offset",
                tuple(f'"provider_event_type":"{kind}"' for kind in HANDOFF_BOUNDARIES),
            )
            return [json.loads(row[0]) for row in rows]

    def recent_events(self):
        with closing(self._connect()) as db, db:
            self._sync(db)
            # Sidebar metadata is bounded too; history browsing uses page(), never read_events().
            rows = db.execute(
                "SELECT body FROM events WHERE type IN "
                "('user_message','human','status','terminal_output','file_change','turn_diff') "
                "ORDER BY offset DESC LIMIT 200",
            )
            return list(reversed([json.loads(row[0]) for row in rows]))

    def location_for(self, item_id):
        with closing(self._connect()) as db, db:
            meta = self._sync(db)
            row = db.execute("SELECT position FROM items WHERE id=?", (item_id,)).fetchone()
            return {"cursor": self._cursor(meta["epoch"], row[0]), "order": row[0]} if row else None


class _ProjectionMap:
    """Load only the tool/plan/thought/question touched by a new event."""

    def __init__(self, db, turn_id, kind, changed):
        self.db, self.turn_id, self.kind, self.changed = db, turn_id, kind, changed
        if kind == "steers":
            self.turn_id = ""  # Receipts retain one position across subsequent turn boundaries.

    def get(self, key):
        row = self.db.execute(
            "SELECT body FROM relations JOIN items ON items.id=relations.item_id "
            "WHERE relations.turn_id=? AND kind=? AND alias=?",
            (self.turn_id, self.kind, key),
        ).fetchone()
        if row is not None:
            item = json.loads(row[0])
            self.changed.append(item)
            return item
        return None

    def __contains__(self, key):
        return (
            self.db.execute(
                "SELECT 1 FROM relations WHERE turn_id=? AND kind=? AND alias=?",
                (self.turn_id, self.kind, key),
            ).fetchone()
            is not None
        )

    def __getitem__(self, key):
        result = self.get(key)
        if result is None:
            raise KeyError(key)
        return result

    def __setitem__(self, key, item):
        if item["type"] not in {"question", "message"} and not item["id"].startswith(
            self.turn_id + ":"
        ):
            item["id"] = f"{self.turn_id}:{item['id']}"
        self.db.execute(
            "INSERT OR REPLACE INTO relations VALUES (?,?,?,?)",
            (self.turn_id, self.kind, key, item["id"]),
        )

    def values(self):
        rows = self.db.execute(
            "SELECT body FROM items WHERE turn_id=? AND json_extract(body,'$.status')='running' "
            "AND json_extract(body,'$.type')='tool'",
            (self.turn_id,),
        )
        values = [json.loads(row[0]) for row in rows]
        self.changed.extend(values)
        return values
