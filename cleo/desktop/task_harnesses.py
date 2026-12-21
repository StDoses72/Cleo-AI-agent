"""Task choices with additive registration in the existing harness configuration."""

import json
from pathlib import Path

from cleo.config.settings import (
    PERSISTABLE_PROVIDER_TYPES,
    AcpHarnessOptions,
    AcpHarnessSettings,
    AntigravityHarnessSettings,
    ClaudeHarnessSettings,
    InteractiveSdkSettings,
    ProductivityProviderSettings,
    ProductivitySettings,
)
from cleo.i18n import tr


def task_providers(settings: ProductivitySettings) -> dict[str, ProductivityProviderSettings]:
    """Purpose: Expose built-in coding harnesses for development tasks.

    Input: Existing harness settings, including explicit disabled entries.
    Output: A new mapping; saved names, options and enabled flags take precedence.
    """
    builtins: dict[str, ProductivityProviderSettings] = {
        "claude": ClaudeHarnessSettings(),
        # Kimi 2 no longer accepts the Wire SDK startup arguments.
        "kimi": AcpHarnessSettings(options=AcpHarnessOptions(command="kimi", args=["acp"])),
        "qwen": AcpHarnessSettings(options=AcpHarnessOptions(command="qwen", args=["--acp"])),
        "glm": InteractiveSdkSettings(type="opencode_sdk"),
        "minimax": AcpHarnessSettings(
            options=AcpHarnessOptions(command="mcode", args=["acp", "--no-ptc"]),
        ),
        # Keep existing Copilot ACP sessions on their original transport.
        "copilot-sdk": InteractiveSdkSettings(type="copilot_sdk"),
        **{
            name: AcpHarnessSettings(options=AcpHarnessOptions(command=name, args=args))
            for name, args in {
                "gemini": ["--acp"],
                "copilot": ["--acp", "--stdio"],
                "grok": ["agent", "stdio"],
                "opencode": ["acp"],
            }.items()
        },
        # Gemini on a Google AI Pro / Ultra subscription: the Antigravity CLI's own ACP server.
        "antigravity": AcpHarnessSettings(options=AcpHarnessOptions(command="agy", args=["acp"])),
        # Gemini on an API key or Google Cloud through the Antigravity SDK (ADR 0016).
        "antigravity-sdk": AntigravityHarnessSettings(),
    }
    return {**settings.providers, **{
        name: provider for name, provider in builtins.items() if name not in settings.providers
    }}


def register_task_provider(path: Path, name: str, provider: ProductivityProviderSettings) -> None:
    """Purpose: Make a newly selected harness recognizable to previous program versions.

    Input: Existing harnesses.json, selected preset name and existing-schema settings.
    Output: Atomically add one entry; unreadable/newer data and existing entries stay intact.
    A type older versions cannot read is not written: it stays a runtime-only preset.
    """
    from cleo.desktop.configuration import _atomic_write

    if provider.type not in PERSISTABLE_PROVIDER_TYPES:
        return

    raw = json.loads(path.read_text(encoding="utf-8"))
    # Refuse unknown schemas rather than serializing them through lossy model defaults.
    current = ProductivitySettings.model_validate(raw)
    if name in current.providers:
        if not current.providers[name].enabled:
            raise ValueError(f"Harness {name!r} is disabled in configuration.")
        if current.providers[name] != provider:
            raise ValueError(tr("task_harnesses.harness_configuration_changed_reopen_cleo_before"))
        return
    providers = raw.setdefault("providers", {
        key: value.model_dump(mode="json") for key, value in current.providers.items()
    })
    providers[name] = provider.model_dump(mode="json")
    ProductivitySettings.model_validate(raw)
    _atomic_write(path, raw)
