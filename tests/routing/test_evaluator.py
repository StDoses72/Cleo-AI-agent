import asyncio
from types import SimpleNamespace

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


def test_api_evaluator_uses_selected_model_and_reports_only_usage(monkeypatch):
    async def scenario():
        settings, selection = configured()
        seen = []

        class Model:
            async def ainvoke(self, messages):
                return SimpleNamespace(content="{}", response_metadata={}, usage_metadata={
                    "input_tokens": 20, "output_tokens": 10, "total_tokens": 30,
                    "private": "must-not-be-returned",
                })

        def build(**kwargs):
            seen.append(kwargs["model"])
            return Model()

        monkeypatch.setattr("langchain.chat_models.init_chat_model", build)
        result = await complete_assessment(evaluator_profile(settings, selection), "rules", "task")
        assert seen == ["fixture-evaluator"]
        assert result.text == "{}" and result.usage == {
            "input_tokens": 20, "output_tokens": 10, "total_tokens": 30,
        }

    asyncio.run(scenario())
