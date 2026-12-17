from pathlib import Path

import pytest
from openai_codex import Sandbox
from pydantic import ValidationError

from cleo.config.settings import ProductivitySettings, load_settings
from cleo.integrations.harnesses.acp import AcpProvider
from cleo.integrations.harnesses.claude import ClaudeProvider
from cleo.integrations.harnesses.codex import CodexProvider
from cleo.integrations.harnesses.factory import build_agent_adapter, create_provider

PROJECT_ROOT = Path(__file__).resolve().parents[2]
TEMPLATE_ROOT = PROJECT_ROOT / "cleo" / "config" / "templates"


def test_separate_harnesses_config_loads_into_runtime_settings() -> None:
    settings = load_settings(
        TEMPLATE_ROOT / "cleo.example.json",
        TEMPLATE_ROOT / "harnesses.example.json",
    )

    assert settings.productivity.default_provider == "codex"
    assert settings.productivity.provider("codex").type == "codex_sdk"
    opencode = settings.productivity.provider("opencode")
    assert opencode.type == "acp"
    assert not opencode.enabled
    assert opencode.options.command == "opencode"
    assert opencode.options.args == ["acp"]
    assert opencode.options.model_config_id is None


def test_factory_builds_configured_provider_types(tmp_path: Path) -> None:
    productivity = ProductivitySettings.model_validate(
        {
            "default_provider": "codex",
            "providers": {
                "codex": {
                    "type": "codex_sdk",
                    "model": "gpt-test",
                    "options": {
                        "approval_mode": "auto_review",
                        "sandbox": "read-only",
                    },
                },
                "claude": {
                    "type": "claude_sdk",
                    "model": "claude-test",
                    "models": ["claude-test", "claude-other"],
                    "options": {"permission_mode": "plan"},
                },
                "acp-test": {
                    "type": "acp",
                    "options": {
                        "command": "agent-command",
                        "args": ["--acp"],
                        "auto_approve": True,
                    },
                },
                "disabled": {
                    "type": "claude_sdk",
                    "enabled": False,
                },
            },
        }
    )

    adapter = build_agent_adapter(tmp_path, productivity)

    assert adapter.providers == ("codex", "claude", "acp-test")
    codex = create_provider("codex", productivity.provider("codex"))
    claude = create_provider("claude", productivity.provider("claude"))
    acp = create_provider("acp-test", productivity.provider("acp-test"))
    assert isinstance(codex, CodexProvider)
    assert codex._default_model == "gpt-test"
    assert codex._approval_mode == "auto_review"
    assert codex._sandbox is Sandbox.read_only
    assert isinstance(claude, ClaudeProvider)
    assert claude._default_model == "claude-test"
    assert claude._models == ("claude-test", "claude-other")
    assert claude._permission_mode == "plan"
    assert productivity.provider("claude").models == ["claude-test", "claude-other"]
    assert isinstance(acp, AcpProvider)
    assert acp._spec.command == "agent-command"
    assert acp._spec.args == ("--acp",)


@pytest.mark.parametrize(
    "payload",
    [
        {
            "default_provider": "missing",
            "providers": {"codex": {"type": "codex_sdk"}},
        },
        {
            "default_provider": "codex",
            "providers": {
                "codex": {"type": "codex_sdk", "enabled": False},
            },
        },
    ],
)
def test_productivity_default_provider_must_be_enabled(payload: dict) -> None:
    with pytest.raises(ValidationError):
        ProductivitySettings.model_validate(payload)


def test_sync_providers_swaps_changed_harnesses_for_new_sessions(tmp_path: Path) -> None:
    def productivity(args, *, gemini_enabled=True):
        return ProductivitySettings.model_validate({
            "default_provider": "codex",
            "providers": {
                "codex": {"type": "codex_sdk", "model": "gpt-test"},
                "agent": {"type": "acp", "options": {"command": "agent", "args": args}},
                "gemini": {"type": "acp", "enabled": gemini_enabled,
                           "options": {"command": "gemini"}},
            },
        })

    from cleo.integrations.harnesses.factory import sync_providers

    adapter = build_agent_adapter(tmp_path, productivity(["acp"]))
    codex = adapter.provider_control("codex")
    agent = adapter.provider_control("agent")

    changed = sync_providers(adapter, productivity(["acp", "--fast"], gemini_enabled=False))

    assert changed == ["agent", "gemini"]
    assert adapter.provider_control("codex") is codex
    assert adapter.provider_control("agent") is not agent
    assert adapter.providers == ("codex", "agent")
    assert sync_providers(adapter, productivity(["acp", "--fast"], gemini_enabled=False)) == []


def test_legacy_routing_switch_never_changes_swarm_launches(tmp_path):
    from cleo.integrations.harnesses.factory import sync_providers

    productivity = ProductivitySettings.model_validate({
        "default_provider": "codex", "providers": {"codex": {"type": "codex_sdk"}},
    })
    computer = tmp_path / "config/computer-use.json"
    computer.parent.mkdir()
    sources = computer.with_name("memory-sources.json")
    adapter = build_agent_adapter(
        tmp_path, productivity, computer_config_path=computer, source_config_path=sources,
    )
    original = adapter.provider_control("codex")
    key = "a" * 32
    for policy in ('{"enabled":true}', '{"enabled":false}'):
        computer.with_name("routing.json").write_text(policy, encoding="utf-8")
        assert sync_providers(adapter, productivity) == []
        assert adapter.provider_control("codex") is original
        fresh = build_agent_adapter(
            tmp_path, productivity, computer_config_path=computer, source_config_path=sources,
        )
        for memory in (adapter.memory_mcp, fresh.memory_mcp):
            assert memory.source_config_path == sources
            assert memory._tool_args(key) == [*memory.args, "--swarm-parent-key", key]
