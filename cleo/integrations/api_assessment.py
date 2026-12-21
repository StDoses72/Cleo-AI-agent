"""One text-only request for an independent task boundary assessment."""

from urllib.parse import quote

import httpx

from cleo.config.settings import AgentProfile
from cleo.integrations.model_catalog import api_connection


def _request(profile: AgentProfile, instructions: str, prompt: str) -> tuple[str, dict]:
    limit = min(profile.max_tokens, 2048)
    model = profile.model
    user = {"role": "user", "content": prompt}
    if profile.provider == "anthropic":
        return "/messages", {
            "model": model, "system": instructions, "messages": [user],
            "max_tokens": limit, "temperature": profile.temperature,
        }
    if profile.provider == "google_genai":
        name = quote(model.removeprefix("models/"), safe="")
        return f"/models/{name}:generateContent", {
            "systemInstruction": {"parts": [{"text": instructions}]},
            "contents": [{"role": "user", "parts": [{"text": prompt}]}],
            "generationConfig": {"maxOutputTokens": limit, "temperature": profile.temperature},
        }
    body = {"model": model, "messages": [{"role": "system", "content": instructions}, user]}
    if model.startswith(("o1", "o3", "o4", "gpt-5")):
        body["max_completion_tokens"] = limit
    else:
        body["max_tokens"] = limit
        body["temperature"] = profile.temperature
    return "/chat/completions", body


def _tokens(source: dict, inputs: str, outputs: str, total: str) -> dict[str, int]:
    keys = {"input_tokens": inputs, "output_tokens": outputs, "total_tokens": total}
    counts = {
        key: value for key, field in keys.items()
        if type(value := source.get(field)) is int and value >= 0
    }
    if "input_tokens" in counts and "output_tokens" in counts:
        counts.setdefault("total_tokens", counts["input_tokens"] + counts["output_tokens"])
    return counts


def _reply(provider: str, data: dict) -> tuple[str, dict[str, int]]:
    usage = data.get("usage") or {}
    if provider == "anthropic":
        finish = data.get("stop_reason")
        content = data["content"]
        counts = _tokens(usage, "input_tokens", "output_tokens", "total_tokens")
    elif provider == "google_genai":
        choice = data["candidates"][0]
        finish = choice.get("finishReason")
        content = choice.get("content", {}).get("parts", [])
        counts = _tokens(
            data.get("usageMetadata") or {}, "promptTokenCount", "candidatesTokenCount",
            "totalTokenCount",
        )
    else:
        choice = data["choices"][0]
        finish = choice.get("finish_reason")
        content = choice.get("message", {}).get("content")
        counts = _tokens(usage, "prompt_tokens", "completion_tokens", "total_tokens")
    if finish in {"length", "max_tokens", "MAX_TOKENS"}:
        raise ValueError("评估输出被截断。")
    if isinstance(content, list):
        content = "".join(
            part if isinstance(part, str) else part.get("text", "")
            for part in content
            if isinstance(part, str) or (
                isinstance(part, dict) and not part.get("thought")
                and part.get("type", "text") == "text"
            )
        )
    if not isinstance(content, str) or not content.strip():
        raise ValueError("评估模型没有返回文本。")
    return content, counts


async def assess(
    profile: AgentProfile, instructions: str, prompt: str,
) -> tuple[str, dict[str, int]]:
    base, headers = api_connection(profile)
    path, body = _request(profile, instructions, prompt)
    # Task tracking applies one timeout to the entire assessment.
    async with httpx.AsyncClient(timeout=None, follow_redirects=False) as client:
        response = await client.post(base + path, headers=headers, json=body)
    if not response.is_success:
        raise ValueError(f"评估请求失败 (HTTP {response.status_code})。")
    try:
        payload = response.json()
    except ValueError:
        raise ValueError("评估模型返回了无效的 JSON。") from None
    try:
        return _reply(profile.provider, payload)
    except (AttributeError, IndexError, KeyError, TypeError):
        raise ValueError("评估模型返回了无效的响应。") from None
