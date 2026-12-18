"""Recognize unambiguous whole-turn runtime directives from the user's own text."""

import re

# Keep scoped, comparative and ambiguous instructions with the coordinating model.
# A structured selection from the UI always takes precedence over this shorthand.
_DIRECT = re.compile(
    r"^\s*(?:/swarm\s+)?(?:请|please\s+)?(?:全部|统一|全程|只|都)?"
    r"(?:使用|用|指定|让|use\s+|run\s+(?:with|on)\s+)"
    r"\s*[`'\"]?([\w.-]+?)(?=[^a-zA-Z0-9_.-]|$)", re.I | re.ASCII,
)
_MODEL = re.compile(
    r"^[`'\"]?\s*(?:(?:的|[/:：]|with\s+|using\s+)\s*)?"
    r"(?:(?:model\b|模型)\s*[:=：]?\s*)?[`'\"]?([\w][\w./:+-]*[\w+])", re.I | re.ASCII,
)


def user_selection(text: str, productivity) -> dict[str, str]:
    match = _DIRECT.match(text)
    if not match:
        return {}
    if not getattr(productivity, "providers", None):
        return {}
    from cleo.desktop.task_harnesses import task_providers

    providers = task_providers(productivity)
    names = {name.casefold(): name for name in providers}
    provider = names.get(match[1].casefold())
    if not provider:
        return {}
    rest = text[match.end():]
    if provider == "claude":
        rest = re.sub(r"^\s+code\b", "", rest, flags=re.I | re.ASCII)
    if any(re.search(rf"(?<![a-z0-9_.-]){re.escape(key)}(?![a-z0-9_.-])", rest, re.I)
           for key in names if names[key] != provider):
        return {}
    choice = {"provider": provider}
    if model := _MODEL.match(rest):
        settings = providers[provider]
        known = [getattr(settings, "model", None), *getattr(settings, "models", ())]
        explicit = re.search(r"model\b|模型|[/:：]", rest[:model.start(1)], re.I)
        familiar = re.match(r"(?:gpt-|claude-|gemini-|opus\b|sonnet\b|haiku\b|o\d)", model[1], re.I)
        if model[1] in known or explicit or familiar:
            choice["model"] = model[1]
    return choice
