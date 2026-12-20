import os

from cleo.integrations.subscriptions import runtime_environment


def test_runtime_environment_does_not_mutate_parent_or_inherit_api_billing(monkeypatch):
    monkeypatch.setenv("XAI_API_KEY", "do-not-use")
    monkeypatch.setenv("OPENAI_API_KEY", "do-not-use")
    monkeypatch.setenv("COPILOT_PROVIDER_BASE_URL", "https://billing.example")
    result = runtime_environment()
    assert "XAI_API_KEY" not in result
    assert "OPENAI_API_KEY" not in result
    assert "COPILOT_PROVIDER_BASE_URL" not in result
    assert os.environ["XAI_API_KEY"] == "do-not-use"
