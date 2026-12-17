"""Local model-profile configuration used by the desktop settings UI."""

from __future__ import annotations

import json
import os
import re
import secrets
import tempfile
from pathlib import Path
from typing import Any

from cleo.config.settings import AgentProfile
from cleo.i18n import tr

_PROFILE_NAME = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$")


def read_model_settings(config_path: Path | str) -> dict[str, Any]:
    raw = _read_config(config_path)
    agents = raw.get("profiles", {}).get("agents", {})
    active = raw.get("active_profiles", {})
    return {
        "profiles": [
            {
                "name": name,
                "displayName": str(profile.get("display_name") or name),
                "models": list(dict.fromkeys([profile["model"], *profile.get("models", [])])),
                "provider": str(profile.get("provider") or ""),
                "model": str(profile.get("model") or ""),
                "baseUrl": profile.get("base_url"),
                "maxTokens": int(profile.get("max_tokens") or 100_000),
                "hasApiKey": bool(str(profile.get("api_key") or "").strip()),
                "backend": profile.get("backend", "api"),
                "executable": profile.get("executable") or "",
            }
            for name, profile in sorted(agents.items())
            if isinstance(profile, dict)
        ],
        "activeAgent": str(active.get("agent") or ""),
    }


def save_model_profile(config_path: Path | str, profile: dict[str, Any]) -> dict[str, Any]:
    path = Path(config_path).expanduser().resolve()
    raw = _read_config(path)
    name = str(profile.get("name") or "").strip()
    if not _PROFILE_NAME.fullmatch(name):
        raise ValueError(tr("configuration.profile_names_can_contain_only_letters_digits_un"))

    agents = raw.setdefault("profiles", {}).setdefault("agents", {})
    existing = agents.get(name) if isinstance(agents.get(name), dict) else {}
    api_key = str(profile.get("apiKey") or "").strip() or str(existing.get("api_key") or "").strip()
    backend = str(profile.get("backend") or "api")
    if backend != "api":
        api_key = ""
    if backend == "api" and not api_key:
        raise ValueError(tr("configuration.an_api_key_is_required_when_adding_a_model_profi"))

    candidate = {
        "provider": str(profile.get("provider") or "").strip(),
        "model": str(profile.get("model") or "").strip(),
        "api_key": api_key,
        "base_url": str(profile.get("baseUrl") or "").strip() or None,
        "max_tokens": int(profile.get("maxTokens") or 100_000),
        "temperature": float(existing.get("temperature", 0.7)),
        "backend": backend,
        "executable": str(profile.get("executable") or "").strip() or None,
        "models": profile.get("models", existing.get("models", [])),
        "display_name": (
            _connection_label(profile["displayName"], agents, name)
            if "displayName" in profile else existing.get("display_name")
        ),
    }
    validated = AgentProfile.model_validate(candidate)
    agents[name] = {
        "provider": validated.provider,
        "model": validated.model,
        "api_key": api_key,
        "base_url": validated.base_url,
        "max_tokens": validated.max_tokens,
        "temperature": validated.temperature,
        "backend": validated.backend,
        "executable": validated.executable,
        "models": validated.models,
        "display_name": validated.display_name,
    }
    active = raw.setdefault("active_profiles", {})
    if bool(profile.get("activateAgent")):
        active["agent"] = name
    _atomic_write(path, raw)
    return read_model_settings(path)


def create_model_connection(config_path: Path | str, connection: dict[str, Any]) -> dict[str, Any]:
    path = Path(config_path).expanduser().resolve()
    raw = _read_config(path)
    agents = raw["profiles"]["agents"]
    label = _connection_label(connection.get("displayName"), agents)
    models = connection.get("models")
    if not isinstance(models, list) or not models or any(
        not isinstance(value, str) or not value.strip() for value in models
    ):
        raise ValueError(tr("configuration.select_or_enter_at_least_one_model"))
    models = list(dict.fromkeys(value.strip() for value in models))
    profile = AgentProfile(
        backend=connection.get("backend", "api"), provider=connection["provider"],
        model=models[0], models=models, display_name=label,
        api_key=connection.get("apiKey") or "", base_url=connection.get("baseUrl") or None,
        executable=connection.get("executable") or None,
    )
    identifier = f"connection_{secrets.token_hex(8)}"
    if identifier in agents:
        raise ValueError(tr("configuration.connection_id_collision_try_again"))
    agents[identifier] = {
        **profile.model_dump(mode="json", exclude={"api_key"}),
        "api_key": profile.api_key.get_secret_value(),
    }
    _atomic_write(path, raw)
    return read_model_settings(path)


def select_chat_model(config_path: Path | str, profile_id: str, model: str) -> dict[str, Any]:
    path = Path(config_path).expanduser().resolve()
    raw = _read_config(path)
    agents = raw["profiles"]["agents"]
    if profile_id not in agents:
        raise ValueError(tr("configuration.model_connection_not_found"))
    profile = AgentProfile.model_validate(agents[profile_id])
    if model not in profile.available_models:
        raise ValueError(tr("configuration.the_model_does_not_belong_to_the_selected_connec"))
    active = raw["active_profiles"]
    agents[profile_id]["models"] = profile.available_models
    agents[profile_id]["model"] = model
    active["agent"] = profile_id
    _atomic_write(path, raw)
    return read_model_settings(path)


def rename_model_connection(config_path: Path | str, profile_id: str, label: str) -> dict[str, Any]:
    path = Path(config_path).expanduser().resolve()
    raw = _read_config(path)
    agents = raw["profiles"]["agents"]
    if profile_id not in agents:
        raise ValueError(tr("configuration.model_connection_not_found"))
    agents[profile_id]["display_name"] = _connection_label(label, agents, profile_id)
    _atomic_write(path, raw)
    return read_model_settings(path)


def remove_model_connection(config_path: Path | str, profile_id: str) -> dict[str, Any]:
    path = Path(config_path).expanduser().resolve()
    raw = _read_config(path)
    active = raw["active_profiles"]
    if profile_id == active.get("agent"):
        raise ValueError(tr("configuration.this_connection_is_in_use_switch_to_another_mode"))
    if profile_id not in raw["profiles"]["agents"]:
        raise ValueError(tr("configuration.model_connection_not_found"))
    del raw["profiles"]["agents"][profile_id]
    _atomic_write(path, raw)
    return read_model_settings(path)


def _connection_label(value: Any, agents: dict, exclude: str | None = None) -> str:
    label = str(value or "").strip()
    if not label or len(label) > 80:
        raise ValueError(tr("configuration.connection_names_must_contain_1_80_characters"))
    if any(
        str(profile.get("display_name") or name).casefold() == label.casefold()
        for name, profile in agents.items() if name != exclude
    ):
        raise ValueError(tr("configuration.this_connection_name_is_already_in_use"))
    return label


def _read_config(config_path: Path | str) -> dict[str, Any]:
    path = Path(config_path).expanduser().resolve()
    with path.open(encoding="utf-8") as handle:
        raw = json.load(handle)
    if not isinstance(raw, dict):
        raise ValueError(tr("configuration.cleo_configuration_must_be_a_json_object"))
    return raw


def _atomic_write(path: Path, payload: dict[str, Any]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    descriptor, temporary_name = tempfile.mkstemp(
        prefix=f".{path.name}.", suffix=".tmp", dir=path.parent
    )
    try:
        with os.fdopen(descriptor, "w", encoding="utf-8") as handle:
            json.dump(payload, handle, ensure_ascii=False, indent=2)
            handle.write("\n")
        os.replace(temporary_name, path)
    except Exception:
        try:
            os.unlink(temporary_name)
        except FileNotFoundError:
            pass
        raise
