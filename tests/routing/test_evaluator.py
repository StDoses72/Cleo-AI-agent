import asyncio
import json
from types import SimpleNamespace

import httpx
import pytest

from cleo.config.settings import AgentProfile
from cleo.routing.evaluator import complete_assessment, evaluator_profile
from cleo.routing.models import EvaluatorSettings


def configured(backend="api"):
    """Purpose: Provide connected model metadata only. Output: isolated API/harness profile."""
    profile = AgentProfile(
        provider="openai" if backend == "api" else backend, backend=backend,
        model="fixture-evaluator", api_key="private-fixture-key" if backend == "api" else "",
    )
    settings = SimpleNamespace(profiles=SimpleNamespace(agents={"evaluator": profile}))
    selection = EvaluatorSettings(
        mode="independent", profile_id="evaluator", model="fixture-evaluator",
    )
    return settings, selection


@pytest.mark.parametrize("backend", ["api", "codex", "claude_code"])
def test_explicit_evaluator_connection_and_model_validation(backend):
    settings, selection = configured(backend)
    assert evaluator_profile(settings, selection).backend == backend
    selection.model = "unconnected-model"
    with pytest.raises(ValueError, match="模型目录"):
        evaluator_profile(settings, selection)


def test_harness_evaluator_uses_existing_isolated_transport(monkeypatch):
    async def scenario():
        settings, selection = configured("codex")
        profile = evaluator_profile(settings, selection)
        seen = []

        async def complete(selected, cwd, instructions, prompt):
            assert selected.model == "fixture-evaluator" and cwd.is_dir()
            seen.append(cwd)
            return "{}"

        monkeypatch.setattr("cleo.integrations.subscriptions.subscription_text", complete)
        assert (await complete_assessment(profile, "instructions", "subtask")).text == "{}"
        assert seen and not seen[0].exists()

    asyncio.run(scenario())


def api_reply(monkeypatch, provider, handler, **options):
    settings, selection = configured()
    profile = evaluator_profile(settings, selection).model_copy(
        update={"provider": provider, **options},
    )
    original = httpx.AsyncClient
    monkeypatch.setattr(
        httpx, "AsyncClient",
        lambda **kwargs: original(transport=httpx.MockTransport(handler), **kwargs),
    )
    return asyncio.run(complete_assessment(profile, "rules", "task"))


@pytest.mark.parametrize("provider", ["openai", "anthropic", "google_genai"])
def test_api_evaluator_uses_selected_model_and_reports_only_usage(monkeypatch, provider):
    def handler(request):
        assert request.method == "POST"
        body = json.loads(request.content)
        assert "private-fixture-key" not in str(request.url) + str(body)
        if provider == "google_genai":
            assert request.url.path == "/v1beta/models/fixture-evaluator:generateContent"
            assert request.headers["x-goog-api-key"] == "private-fixture-key"
            assert body["generationConfig"]["maxOutputTokens"] == 2048
            assert body["systemInstruction"]["parts"][0]["text"] == "rules"
            assert body["contents"][0]["parts"][0]["text"] == "task"
            return httpx.Response(200, json={
                "candidates": [{"content": {"parts": [
                    {"thought": True, "text": "hidden"}, {"text": "{}"},
                ]}}],
                "usageMetadata": {"promptTokenCount": 20, "candidatesTokenCount": 10,
                                  "totalTokenCount": 30, "private": "ignored"},
            })
        assert body["model"] == "fixture-evaluator"
        assert body["messages"][-1] == {"role": "user", "content": "task"}
        assert body["max_tokens"] == 2048
        if provider == "anthropic":
            assert request.url.path == "/v1/messages"
            assert request.headers["x-api-key"] == "private-fixture-key"
            assert body["system"] == "rules"
            return httpx.Response(200, json={
                "content": [{"type": "text", "text": "{"}, {"type": "text", "text": "}"}],
                "usage": {"input_tokens": 20, "output_tokens": 10, "private": "ignored"},
            })
        assert request.url.path == "/v1/chat/completions"
        assert request.headers["Authorization"] == "Bearer private-fixture-key"
        assert body["messages"][0] == {"role": "system", "content": "rules"}
        return httpx.Response(200, json={
            "choices": [{"message": {"content": "{}"}}],
            "usage": {"prompt_tokens": 20, "completion_tokens": 10, "total_tokens": 30,
                      "private": "ignored"},
        })

    result = api_reply(monkeypatch, provider, handler)
    assert result.text == "{}" and result.usage == {
        "input_tokens": 20, "output_tokens": 10, "total_tokens": 30,
    }


@pytest.mark.parametrize(("provider", "data"), [
    ("openai", {"choices": [{"finish_reason": "length", "message": {"content": "{"}}]}),
    ("anthropic", {"content": [], "stop_reason": "max_tokens"}),
    ("google_genai", {"candidates": [{"finishReason": "MAX_TOKENS"}]}),
])
def test_api_evaluator_rejects_partial_output(monkeypatch, provider, data):
    with pytest.raises(ValueError, match="截断"):
        api_reply(monkeypatch, provider, lambda _: httpx.Response(200, json=data))


def test_api_evaluator_honors_custom_base_and_limit(monkeypatch):
    def handler(request):
        assert str(request.url) == "https://example.org/compat/v1/chat/completions"
        body = json.loads(request.content)
        assert body["max_completion_tokens"] == 512
        assert "temperature" not in body
        return httpx.Response(200, json={
            "choices": [{"message": {"content": "{}"}}],
            "usage": {"prompt_tokens": True, "completion_tokens": -1, "total_tokens": "12"},
        })

    result = api_reply(monkeypatch, "openai", handler, base_url="https://example.org/compat/v1/",
                       model="gpt-5", max_tokens=512)
    assert result.usage == {}


def test_api_evaluator_does_not_forward_key_or_expose_error_body(monkeypatch):
    def handler(request):
        assert request.url.host == "api.anthropic.com"
        return httpx.Response(307, headers={"Location": "https://example.org/"},
                              text="private-fixture-key")

    with pytest.raises(ValueError, match="HTTP 307") as error:
        api_reply(monkeypatch, "anthropic", handler)
    assert "private-fixture-key" not in str(error.value)
