"""Read-only, session-aware search over native conversations, without a body index."""

from __future__ import annotations

import hashlib
import json
import os
import re
import shutil
import sqlite3
import subprocess
import tempfile
from collections import Counter
from contextlib import closing
from dataclasses import dataclass
from functools import lru_cache
from pathlib import Path

from cleo.memory.native import message_records
from cleo.memory.sources import _version
from cleo.routing.scope import parent_binding_path


def _json(obj):
    return json.dumps(obj, ensure_ascii=False, separators=(",", ":"))


@lru_cache(maxsize=1)
def _encoder():
    # tiktoken fetches its vocabulary on a cache miss. History queries must work offline.
    import tiktoken

    cache = os.getenv("TIKTOKEN_CACHE_DIR", os.getenv(
        "DATA_GYM_CACHE_DIR", str(Path(tempfile.gettempdir()) / "data-gym-cache")))
    url = "https://openaipublic.blob.core.windows.net/encodings/o200k_base.tiktoken"
    vocab = Path(cache) / hashlib.sha1(url.encode()).hexdigest()
    if not cache or not vocab.is_file():
        return None
    try:
        # A corrupt cached vocabulary also triggers a remote fetch in tiktoken.
        expected = "446a9538cb6c348e3516120d7c08b09f57c36495e2acfffe59a5bf8b0cfb1a2d"
        if hashlib.sha256(vocab.read_bytes()).hexdigest() != expected:
            return None
        return tiktoken.get_encoding("o200k_base")
    except (OSError, ValueError):
        return None


def _tokens(text):
    enc = _encoder()
    return len(enc.encode_ordinary(text)) if enc else len(text.encode())


def _excerpt(text, position):
    """Bound even a very long log line, retaining the match and valid Unicode."""
    start = max(0, position - 240)
    end = min(len(text), position + 1200)
    part = text[start:end]
    if _tokens(part) > 200:
        lo, hi = 1, len(part)
        while lo < hi:
            length = (lo + hi + 1) // 2
            left = max(0, position - length // 5)
            if _tokens(text[left:left + length]) <= 200:
                lo = length
            else:
                hi = length - 1
        start = max(0, position - lo // 5)
        part = text[start:start + lo]
    return part, len(part) < len(text)


def _catalog(store):
    """The host binds a Cleo ID at prompt time. Never infer it from recency or cwd."""
    owner = None
    if store.parent_key:
        try:
            path = parent_binding_path(store.memory_root, store.parent_key)
            owner = json.loads(path.read_text(encoding="utf-8"))["session_id"]
        except (OSError, ValueError, KeyError, TypeError):
            pass
    titles, current = {}, None
    if store.index_path.is_file():
        try:
            uri = store.index_path.resolve().as_uri() + "?mode=ro"
            with closing(sqlite3.connect(uri, uri=True, timeout=0.1)) as db:
                rows = db.execute(
                    "SELECT id, provider, native_session_id, title, manifest_path FROM sessions "
                    "WHERE native_session_id IS NOT NULL ORDER BY updated_at DESC")
                for sid, provider, native, title, manifest in rows:
                    if not native:
                        continue
                    family = provider
                    if family not in ("codex", "claude"):
                        path = Path(manifest).resolve()
                        if not path.is_relative_to(store.memory_root):
                            continue
                        try:
                            info = json.loads(path.read_text(encoding="utf-8"))
                        except (OSError, ValueError):
                            continue
                        if not isinstance(info, dict) or info.get("id") != sid:
                            continue
                        family = info.get("native_history")
                    if family in ("codex", "claude"):
                        key = family, native
                        if sid == owner:
                            current = key
                        if title:
                            titles.setdefault(key, title)
        except (OSError, sqlite3.Error):
            pass  # The rebuildable Cleo catalog is optional for native history.
    return titles, current


def _candidates(files, terms):
    """rg is a prefilter only. Escapes may conceal matches, so keep those files too."""
    rg = shutil.which("rg")
    if not rg or any(not t.isascii() or "\n" in t or "\x00" in t for t in terms):
        return None
    args = [rg, "--no-config", "--no-ignore", "-0", "-ilF", "--text"]
    # Include Unicode escapes for characters of the literal (but not ubiquitous ANSI
    # escapes in shell outputs, which would force parsing almost every large session).
    letters = "".join(terms)
    for char in sorted(set(letters + letters.upper())):
        args.extend(("-e", f"\\u{ord(char):04x}"))
    for term in terms:
        args.extend(("-e", json.dumps(term)[1:-1]))
    found = set()
    # Pass only previously validated paths. Keep argv within platform limits.
    for i in range(0, len(files), 100):
        try:
            result = subprocess.run([*args, "--", *files[i:i + 100]], capture_output=True,
                                    timeout=10)
        except (OSError, subprocess.TimeoutExpired):
            return None
        if result.returncode not in (0, 1):
            return None
        found.update(Path(os.fsdecode(x)) for x in result.stdout.split(b"\0") if x)
    return found


_PREFIX = re.compile(
    r"^(?:<system-reminder>.*?</system-reminder>|<environment_context>.*?</environment_context>"
    r"|<task-notification>\s*<task-id>.*?</task-notification>"
    r"|# AGENTS\.md instructions for [^\n]*\n\s*<INSTRUCTIONS>.*?</INSTRUCTIONS>)\s*", re.S)


def _user_text(text):
    while prefix := _PREFIX.match(text):
        text = text[prefix.end():]
    if text.startswith("Cleo harness handoff:") and "\n\nCurrent user request:\n" in text:
        text = text.partition("\n\nCurrent user request:\n")[2]
    return text


@dataclass
class Hit:
    key: tuple
    score: tuple
    exact: bool
    fields: dict
    window: str
    position: int
    clipped: bool

    def render(self, ref):
        text, clipped = _excerpt(self.window, self.position)
        result = dict(session_ref=ref, **self.fields, text=text)
        if self.clipped or clipped:
            result["truncated"] = True
        return result


def _scan(path, kind, key, cwd, title, created, version, phrase, words, role, read_body):
    location = (cwd or "").casefold()
    meta = location + "\n" + (title or "").casefold()
    coverage = {w for w in words if w in meta}
    hits, lines, seen = [], [], set()
    updated = None
    question_matched = False
    subagent = kind == "claude" and path.parent.name == "subagents"
    path_hits = sum(w in location for w in words)
    if read_body:
        for index, record in enumerate(message_records(path, kind), 1):
            line, offset, actor, text, identifier, stamp = record
            updated = stamp or updated
            if role and actor != role:
                continue
            if actor == "user":
                if subagent:  # Parent-generated assignment, not a human request.
                    continue
                text = _user_text(text)
            folded = text.casefold()
            exact = bool(phrase and phrase in folded)
            matched = [w for w in words if w in folded]
            if actor == "user":
                question_matched = exact or len(matched) >= 2
            if not exact and not matched:
                continue
            fingerprint = actor, hashlib.sha256(text.strip().encode()).digest()
            if fingerprint in seen:
                continue
            seen.add(fingerprint)
            coverage.update(matched)
            lines.append((exact, actor == "user", question_matched, len(matched), line))
            if not exact and len(matched) < min(2, len(words)):
                continue
            pos = folded.index(phrase) if exact else min(folded.index(w) for w in matched)
            start = max(0, pos - 240)
            window = text[start:pos + 1200]
            fields = dict(message_id=identifier, message_index=index, line=line,
                          byte_offset=offset, timestamp=stamp, role=actor,
                          matched_keywords=matched)
            if subagent:
                fields["subagent"] = True
            # A brief original question should beat a long reply restating more aliases.
            nearby = sum(w in folded[max(pos - 120, 0):pos + 240] for w in matched)
            score = (actor == "user", question_matched, len(matched), path_hits, nearby,
                     stamp or "", key, line)
            hits.append(Hit(key, score, exact, fields, window, pos - start,
                            len(window) < len(text)))
    related = phrase and phrase in meta or words and len(coverage) >= min(2, len(words))
    if not hits and not related:
        return None
    if role and not lines:
        return None
    score = (len(coverage), path_hits, bool(hits), updated or created or "", key)
    info = dict(source=kind, session_id=key[1], title=title, cwd=cwd, file=str(path),
                created_at=created, updated_at=updated,
                matched_keywords=[w for w in words if w in coverage], matched_messages=len(lines),
                matched_lines=[x[-1] for x in sorted(lines, reverse=True)[:5]],
                file_size=path.stat().st_size, version=version)
    return score, info, hits


def _rank(hits):
    """Give each session a first result before displaying its lower-ranked hits."""
    counts = Counter()

    def rank(hit):
        counts[hit.key] += 1
        # A lone literal mention with no other clues should not crowd out stronger hits.
        return len(hit.fields["matched_keywords"]) < 2, counts[hit.key]

    return sorted(sorted(hits, key=lambda h: h.score, reverse=True), key=rank)


def _merge(left, right):
    """Native snapshots and Claude subagent files can share a session ID.

    Keep one conversation reference. Hits unique to another file must carry their own
    position and version rather than pointing to the same line in the main transcript.
    """
    def priority(item):
        path = Path(item[1]["file"])
        return path.parent.name != "subagents", item[0], str(path)

    primary, extra = sorted((left, right), key=priority, reverse=True)
    score, info, hits = primary
    _, other, more = extra
    known = {(h.fields["role"], h.window) for h in hits}
    for hit in more:
        if (hit.fields["role"], hit.window) in known:
            continue
        hit.fields.setdefault("file", other["file"])
        hit.fields.setdefault("version", other["version"])
        hits.append(hit)
        info["matched_messages"] += 1
    info["matched_keywords"] = list(dict.fromkeys(
        info["matched_keywords"] + other["matched_keywords"]))
    return (len(info["matched_keywords"]), *score[1:]), info, hits


def _collect(store, sources, selected, phrase, words, role, excluded, titles):
    files, conversations, errors = {}, {}, []
    for source in sources:
        kind = source["kind"]
        if kind not in ("codex", "claude") or not Path(source["root"]).is_dir():
            continue
        try:
            for path, category in store._paths(source):
                if category != "history":
                    continue
                try:
                    version = _version(path)
                    cwd, sid, created = store._history_header(path, kind)
                    if selected and (not cwd or Path(cwd).resolve() != selected):
                        continue
                    key = (kind, sid or path.stem)
                    if key != excluded:
                        files[path] = key, cwd, created, version
                except (OSError, ValueError) as exc:
                    errors.append(str(exc))
        except OSError as exc:
            errors.append(str(exc))
    candidates = _candidates(list(files), [t for t in (phrase, *words) if t])
    for path, (key, cwd, created, version) in files.items():
        try:
            result = _scan(path, key[0], key, cwd, titles.get(key), created, version,
                           phrase, words, role, candidates is None or path in candidates)
            if _version(path) != version:
                errors.append("Transcript changed during search")
                continue
            if result:
                if key in conversations:
                    result = _merge(conversations[key], result)
                conversations[key] = result
        except (OSError, ValueError) as exc:
            errors.append(str(exc))
    return conversations, errors


def _page(store, conversations, errors, scope, exclusion, limit, budget, cursor, offset, compat):
    hits = [h for _, _, group in conversations.values() for h in group]
    order = sorted(conversations, key=lambda k: conversations[k][0], reverse=True)
    # Message hits carry their conversation with them. The third stream also discovers
    # sessions in which the terms are spread across different messages or metadata.
    streams = [_rank(h for h in hits if h.exact), _rank(h for h in hits if not h.exact),
               [k for k in order if not conversations[k][2]]]
    versions = sorted({h.fields["version"] for h in hits if "version" in h.fields})
    state = [scope, [conversations[k][1] for k in order], versions]
    snapshot = hashlib.sha256(_json(state).encode()).hexdigest()[:16]
    positions = [max(offset, 0), 0, 0]
    if cursor:
        tag, *values = cursor.split(".")
        if tag != snapshot:
            return dict(status="stale", error="Search scope or results changed. Search again.",
                        exact_matches=[], keyword_matches=[], conversations=[], next_cursor=None,
                        trust="reference_only")
        if len(values) != 3 or not all(v.isdecimal() for v in values):
            raise ValueError("Invalid history cursor")
        positions = [int(v) for v in values]
    first = positions.copy()
    result = dict(status="partial" if errors else "ok" if order else "no_match",
                  exact_matches=[], keyword_matches=[], conversations=[],
                  totals=dict(exact=len(streams[0]), keyword=len(streams[1]),
                              conversations=len(order)),
                  current_session=exclusion, next_cursor=None, trust="reference_only")
    if _encoder() is None:
        result["budget_unit"] = "utf8_bytes"
    if exclusion == "unbound":
        result["exclusion_note"] = "No host binding to a native session. Current chat may appear."
    if errors:
        result["errors"] = [s[:120] for s in errors[:2]]
    if compat:
        result.update(matches=[], next_offset=None, errors=result.get("errors", []))
    refs = {}
    groups = [result["exact_matches"], result["keyword_matches"]]

    def continuation():
        more = any(pos < len(stream) for pos, stream in zip(positions, streams, strict=True))
        result["next_cursor"] = ".".join([snapshot, *map(str, positions)]) if more else None
        if compat:
            result["next_offset"] = positions[0] if positions[0] < len(streams[0]) else None

    blocked = set()
    for _ in range(limit):
        for i, stream in enumerate(streams):
            if i in blocked or positions[i] >= len(stream):
                continue
            item = stream[positions[i]]
            key = item if i == 2 else item.key
            meta = conversations[key][1]
            new = key not in refs
            if new:
                refs[key] = f"S{len(refs)+1}"
                result["conversations"].append(dict(ref=refs[key], **meta))
            if i != 2:
                msg = item.render(refs[key])
                groups[i].append(msg)
                if compat:
                    root = store._source(key[0])["root"]
                    result["matches"].append(dict(
                        source=key[0],
                        entry=Path(msg.get("file", meta["file"])).relative_to(root).as_posix(),
                        project_path=meta["cwd"], offset=msg["byte_offset"],
                        version=msg.get("version", meta["version"]),
                        role=msg["role"], excerpt=msg["text"]))
            positions[i] += 1
            continuation()
            if _tokens(_json(result)) > budget:
                # A reference and its first message are indivisible. Retry on the next page.
                positions[i] -= 1
                blocked.add(i)
                if new:
                    refs.pop(key)
                    result["conversations"].pop()
                if i != 2:
                    groups[i].pop()
                    if compat:
                        result["matches"].pop()
                continuation()
    if positions == first and blocked:
        raise ValueError("A result exceeds the page budget. Increase token_budget.")
    return result


def search(store, query, keywords, source, project_path, role, exclude, limit, budget,
           cursor, offset):
    phrase = (query or "").strip().casefold()
    words = list(dict.fromkeys(w.strip().casefold() for w in keywords or [] if w.strip()))
    if not phrase and not words:
        raise ValueError("Provide a non-empty query or keywords")
    if len(words) > 24 or any(len(w) > 256 for w in words):
        raise ValueError("Use up to 24 keywords of at most 256 characters each")
    if source == "all":
        source = None
    if role == "all":
        role = None
    if role not in (None, "user", "assistant"):
        raise ValueError("Unknown message role")
    if not 512 <= budget <= 5000:
        raise ValueError("token_budget must be between 512 and 5000")
    if offset and (cursor or keywords):
        raise ValueError("Use cursor for grouped searches")
    sources = [store._source(source)] if source else store._sources()
    selected = Path(project_path).expanduser().resolve() if project_path else None
    titles, current = _catalog(store)
    excluded = current if exclude else None
    exclusion = "included" if not exclude else "excluded" if current else "unbound"
    conversations, errors = _collect(
        store, sources, selected, phrase, words, role, excluded, titles)
    scope = [phrase, words, source, str(selected), role, exclusion, excluded]
    return _page(store, conversations, errors, scope, exclusion, min(max(limit, 1), 30),
                 budget, cursor, offset, keywords is None)
