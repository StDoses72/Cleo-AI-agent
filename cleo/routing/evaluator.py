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
        from langchain.chat_models import init_chat_model
        from langchain_core.messages import HumanMessage, SystemMessage

        model = init_chat_model(
            model=profile.model, model_provider=profile.provider,
            api_key=profile.api_key.get_secret_value(), base_url=profile.base_url,
            max_tokens=min(profile.max_tokens, 2048), temperature=profile.temperature,
        )
        reply = await model.ainvoke([SystemMessage(content=instructions),
                                    HumanMessage(content=prompt)])
        if reply.response_metadata.get("finish_reason") == "length":
            raise ValueError("评估输出被截断。")
        content = reply.content
        text = content if isinstance(content, str) else "".join(
            item if isinstance(item, str) else item.get("text", "") for item in content
        )
        usage = getattr(reply, "usage_metadata", None) or {}
        return AssessmentReply(text, {
            key: value for key in ("input_tokens", "output_tokens", "total_tokens")
            if isinstance((value := usage.get(key)), int) and not isinstance(value, bool)
            and value >= 0
        })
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
