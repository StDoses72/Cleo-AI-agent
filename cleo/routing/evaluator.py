"""Isolated inference transport for optional task boundary tracking."""


from dataclasses import dataclass
from pathlib import Path
from tempfile import TemporaryDirectory


@dataclass
class AssessmentReply:
    text: str
    usage: dict | None = None


def evaluator_profile(settings, selection):
    """Purpose: Validate an explicitly selected connection/model. Output: immutable profile copy."""
    profile = settings.profiles.agents.get(selection.profile_id)
    if profile is None or profile.backend not in {"api", "codex", "claude_code"}:
        raise ValueError("评估模型连接不存在或不支持只读评估。")
    if not selection.model or selection.model not in profile.available_models:
        raise ValueError("评估模型不在该连接已配置的模型目录中。")
    return profile.model_copy(update={"model": selection.model})


async def complete_assessment(profile, instructions, prompt):
    """Purpose: Reuse supported transports without the live task runtime. Output: bounded text."""
    if profile.backend == "api":
        from cleo.integrations.api_assessment import assess

        text, usage = await assess(profile, instructions, prompt)
        return AssessmentReply(text, usage)
    # Existing planning transport uses a disposable directory, read-only Codex sandbox,
    # and Claude's disabled native tools. It never receives the live project's cwd/index.
    from cleo.integrations.subscriptions import subscription_text
    from cleo.runtime.task_usage import event_usage, usage_observer

    events = []
    token = usage_observer.set(lambda event: events.append(event.model_dump(mode="json")))
    with TemporaryDirectory(prefix="cleo-routing-evaluator-") as temporary:
        try:
            text = await subscription_text(profile, Path(temporary), instructions, prompt)
            usage = event_usage(events)
            return AssessmentReply(text, {
                key: value for key, value in (
                    ("input_tokens", usage["input"]), ("output_tokens", usage["output"]),
                    ("total_tokens", usage["total"]),
                    ("cache_read_input_tokens", usage.get("cacheRead")),
                    ("cache_creation_input_tokens", usage.get("cacheWrite")),
                    ("reported_cost_usd", usage.get("reportedCostUsd")),
                ) if value is not None
            })
        finally:
            usage_observer.reset(token)
