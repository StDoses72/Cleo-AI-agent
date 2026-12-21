"""What a harness can do, declared by its provider class.

Each provider class lists its ``capabilities``; the desktop service derives the runtime
profile (``editable`` turns, ``supportsQuestions``, ``steerMode``, fast mode) and its
guards from them instead of comparing harness type names.
"""

from __future__ import annotations

from enum import StrEnum
from typing import Any


class Capability(StrEnum):
    # Edit an earlier user message and resend from there.
    REWIND = "rewind"
    # Accept extra instructions while a turn is running.
    NATIVE_STEER = "native_steer"
    # Ask the user structured questions during a turn.
    QUESTIONS = "questions"
    # Route tool approvals to the user.
    USER_APPROVALS = "user_approvals"
    # Choose between the default and the fast service tier.
    SERVICE_TIER = "service_tier"
    FORK = "fork"
    # Read sessions created outside Cleo.
    NATIVE_HISTORY = "native_history"
    COMPACT = "compact"
    # Keep what a turn produced when it is cut short, even with no client listening:
    # this harness's events are logged as they arrive, not only when the turn returns.
    LIVE_LOG = "live_log"
    # The native store lets one process write a session at a time (Codex's writer lock).
    # Cleo resumes such a session only to send, and lets go of it once idle (#210).
    SINGLE_WRITER = "single_writer"
    # Bring turns another client ran in the same native session into the Cleo task (#210).
    HISTORY_SYNC = "history_sync"


# Provider methods a capability requires; the test suite checks both directions.
REQUIRED_METHODS: dict[Capability, tuple[str, ...]] = {
    Capability.REWIND: ("rewind",),
    Capability.NATIVE_STEER: ("steer",),
    Capability.QUESTIONS: ("enable_questions", "resolve_question", "pending_questions"),
    Capability.USER_APPROVALS: ("enable_user_approvals", "resolve_approval"),
    Capability.SERVICE_TIER: ("update_session_options",),
    Capability.FORK: ("fork_session",),
    Capability.NATIVE_HISTORY: ("read_native_session",),
    Capability.COMPACT: ("compact_session",),
    Capability.HISTORY_SYNC: ("read_native_turns", "native_turn_events"),
}


TASK_SDK_TYPES = frozenset({"opencode_sdk", "copilot_sdk"})


# What each harness type can do; its provider class declares the same set.
PROVIDER_CAPABILITIES: dict[str, frozenset[Capability]] = {
    "codex_sdk": frozenset({
        Capability.REWIND, Capability.NATIVE_STEER, Capability.QUESTIONS,
        Capability.USER_APPROVALS, Capability.SERVICE_TIER, Capability.FORK,
        Capability.NATIVE_HISTORY, Capability.COMPACT, Capability.SINGLE_WRITER,
        Capability.HISTORY_SYNC,
    }),
    "claude_sdk": frozenset({
        Capability.REWIND, Capability.NATIVE_STEER, Capability.QUESTIONS,
        Capability.USER_APPROVALS, Capability.LIVE_LOG,
    }),
    "acp": frozenset({Capability.USER_APPROVALS}),
    **{kind: frozenset({Capability.USER_APPROVALS}) for kind in TASK_SDK_TYPES},
    "antigravity_sdk": frozenset({Capability.USER_APPROVALS}),
}


def capabilities_of(provider: Any) -> frozenset[Capability]:
    """Purpose: The capabilities a provider (instance or class) declares; none if absent."""
    return frozenset(getattr(provider, "capabilities", ()))
