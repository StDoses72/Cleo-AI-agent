"""Localize application-owned messages without changing user or model content."""

from __future__ import annotations

import json
import re
from collections.abc import Callable, Iterator
from contextlib import contextmanager
from contextvars import ContextVar
from pathlib import Path

_messages = json.loads(Path(__file__).with_name("locales.json").read_text(encoding="utf-8"))
_language: ContextVar[str | Callable[[], str]] = ContextVar("ui_language", default="zh-CN")


def get_language() -> str:
    selected = _language.get()
    return selected() if callable(selected) else selected


@contextmanager
def language_context(language: str | Callable[[], str]) -> Iterator[None]:
    token = _language.set(language)
    try:
        yield
    finally:
        _language.reset(token)


def _format(text: str, params: dict[str, object]) -> str:
    return re.sub(r"\{(\w+)\}", lambda match: str(params[match[1]])
                  if match[1] in params else match[0], text)


def tr(key: str, **params: object) -> str:
    entry = _messages[key]
    return _format(entry.get(get_language(), entry["en"]), params)


def tr_all(key: str, **params: object) -> dict[str, str]:
    """Purpose: A message in every interface language, for a record read later in either one.

    Input: Message key and parameters. Output: ``{"zh-CN": ..., "en": ...}``.
    """
    entry = _messages[key]
    return {language: _format(entry.get(language, entry["en"]), params)
            for language in ("zh-CN", "en")}
