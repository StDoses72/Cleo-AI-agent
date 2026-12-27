"""Short-lived, per-MCP history snapshots for cursor continuations."""

from __future__ import annotations

import sys
from collections import OrderedDict
from threading import Lock, Timer, current_thread
from time import monotonic
from typing import TYPE_CHECKING

if TYPE_CHECKING:
    from cleo.memory.history_search import HistorySnapshot

SEARCH_CACHE_TTL = 120
SEARCH_CACHE_MAX_ENTRIES = 3
SEARCH_CACHE_MAX_BYTES = 2 * 1024 * 1024


def _size(value, limit: int) -> int:
    """Count retained Python objects once, stopping early for broad queries."""
    seen = set()
    total = 0
    pending = [value]
    while pending and total <= limit:
        item = pending.pop()
        if id(item) in seen:
            continue
        seen.add(id(item))
        total += sys.getsizeof(item)
        if total > limit:
            break
        if isinstance(item, dict):
            pending.extend(item.keys())
            pending.extend(item.values())
        elif isinstance(item, (tuple, list)):
            pending.extend(item)
        elif hasattr(item, "__dict__"):
            pending.append(vars(item))
    return total


class HistoryPageCache:
    """One idle timer for all entries. Never hold the lock across I/O or ranking."""

    def __init__(self):
        self._entries: OrderedDict[str, tuple[float, int, HistorySnapshot]] = OrderedDict()
        self._lock = Lock()
        self._timer: Timer | None = None

    def _prune(self, now: float):
        while self._entries and next(iter(self._entries.values()))[0] <= now:
            self._entries.popitem(last=False)
        if not self._entries and self._timer is not None:
            self._timer.cancel()
            self._timer = None

    def _schedule(self, now: float):
        if self._entries and self._timer is None:
            deadline = next(iter(self._entries.values()))[0]
            self._timer = Timer(deadline - now, self._expire)
            self._timer.daemon = True
            self._timer.start()

    def _expire(self):
        with self._lock:
            # A cancelled timer may have already entered its callback.
            if self._timer is not current_thread():
                return
            self._timer = None
            now = monotonic()
            self._prune(now)
            self._schedule(now)

    def get(self, tag: str, scope: str) -> HistorySnapshot | None:
        with self._lock:
            now = monotonic()
            self._prune(now)
            entry = self._entries.get(tag)
            if entry is None or entry[2].scope != scope:
                return None
            _, size, snapshot = entry
            self._entries[tag] = (now + SEARCH_CACHE_TTL, size, snapshot)
            self._entries.move_to_end(tag)
            return snapshot

    def put(self, snapshot: HistorySnapshot):
        size = _size(snapshot, SEARCH_CACHE_MAX_BYTES)
        if size > SEARCH_CACHE_MAX_BYTES:
            return
        with self._lock:
            now = monotonic()
            self._prune(now)
            self._entries.pop(snapshot.tag, None)
            while (len(self._entries) >= SEARCH_CACHE_MAX_ENTRIES or
                   size + sum(e[1] for e in self._entries.values()) > SEARCH_CACHE_MAX_BYTES):
                self._entries.popitem(last=False)
            self._entries[snapshot.tag] = (now + SEARCH_CACHE_TTL, size, snapshot)
            self._schedule(now)

    def discard(self, snapshot: HistorySnapshot):
        with self._lock:
            entry = self._entries.get(snapshot.tag)
            if entry is not None and entry[2] is snapshot:
                del self._entries[snapshot.tag]
            self._prune(monotonic())

    def clear(self):
        """Release pending pages and stop the timer when its MCP owner goes away."""
        with self._lock:
            self._entries.clear()
            self._prune(monotonic())
