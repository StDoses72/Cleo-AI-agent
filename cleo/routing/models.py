"""Validated routing inputs, trusted policy and credential-free execution metadata."""

import json
from datetime import UTC, datetime
from pathlib import Path
from typing import Literal

from pydantic import BaseModel, ConfigDict, Field, model_validator


class Schema(BaseModel):
    model_config = ConfigDict(extra="forbid", hide_input_in_errors=True, allow_inf_nan=False)


class BenchmarkBinding(Schema):
    record_id: str
    model_version: str
    effort: str | None = None
    family: Literal["model", "coding_agent"] = "model"
    harness: str | None = None
    harness_version: str | None = None


class CandidatePolicy(Schema):
    enabled: bool = True
    tier: Literal["economy", "balanced", "strong"] = "balanced"
    model_version: str | None = None
    harness_version: str | None = None
    capabilities: dict[str, bool | None] = Field(default_factory=dict)
    context_window: int | None = Field(default=None, gt=0)
    cost_type: Literal["api", "subscription", "unknown"] = "unknown"
    input_usd_per_million: float | None = Field(default=None, ge=0)
    output_usd_per_million: float | None = Field(default=None, ge=0)
    cache_hit_usd_per_million: float | None = Field(default=None, ge=0)
    cache_write_usd_per_million: float | None = Field(default=None, ge=0)
    output_tokens_per_second: float | None = Field(default=None, gt=0)
    latency_seconds: float | None = Field(default=None, ge=0)
    benchmark: BenchmarkBinding | None = None
    replay_safe_read_only: bool = False


class EvaluatorSettings(Schema):
    mode: Literal["default", "main", "independent"] = "default"
    profile_id: str | None = None
    model: str | None = None
    timeout_seconds: int = Field(default=60, ge=5, le=180)


# Retired AA dispatch keys are accepted on upgrade. They carry no Swarm authority.
_RETIRED = {
    "enabled", "strategy", "auto_refresh_benchmarks", "feedback_enabled", "feedback_min_samples",
    "feedback_weight_cap", "permission_preset", "fallback_candidate", "complexity_tiers",
    "max_auto_upgrades", "automatic_upgrade", "allow_cross_backend_delegation", "max_depth",
    "max_task_seconds", "checks", "checks_by_task_type",
}


class RoutingSettings(Schema):
    """Swarm defaults, model references and optional task boundary tracking."""
    task_tracking_enabled: bool = False
    default_mode: Literal["manual", "auto"] = "auto"
    evaluator: EvaluatorSettings = Field(default_factory=EvaluatorSettings)
    cache_ttl_seconds: int = Field(default=86400, ge=1, le=2592000)
    catalog_ttl_seconds: int = Field(default=300, ge=1, le=86400)
    aa_key_env: str = Field(default="ARTIFICIAL_ANALYSIS_API_KEY", pattern=r"^[A-Z][A-Z0-9_]*$")
    aa_access: Literal["free", "pro"] = "free"
    candidates: dict[str, CandidatePolicy] = Field(default_factory=dict)
    preference: Literal["quality", "cost", "latency"] = "quality"
    max_soft_budget_usd: float | None = Field(default=None, gt=0)

    @model_validator(mode="before")
    @classmethod
    def read_previous_versions(cls, values):
        if isinstance(values, dict):
            return {key: value for key, value in values.items() if key not in _RETIRED}
        return values


class Candidate(Schema):
    id: str
    connection: str
    provider: str
    backend: str
    model: str
    model_version: str | None = None
    harness_version: str | None = None
    effort: str | None = None
    enabled: bool = True
    available: bool | None = None
    checked_at: datetime | None = None
    capabilities: dict[str, bool | None] = Field(default_factory=dict)
    context_window: int | None = None
    policy: CandidatePolicy = Field(default_factory=CandidatePolicy)
    quota: dict[str, float | str | None] | None = None
    status_reason: str | None = None
    execution_restriction: str | None = None
    availability_scope: str | None = None
    availability_source: str = "catalog_only"


def utcnow() -> datetime:
    """Purpose: Use UTC in cache/attempt metadata. Input: none. Output: aware timestamp."""
    return datetime.now(UTC)


def load_policy(path: Path) -> RoutingSettings:
    """Purpose: Read trusted operator policy. Input: path. Output: validated policy/defaults."""
    policy = (RoutingSettings.model_validate_json(path.read_text(encoding="utf-8"))
              if path.is_file() else RoutingSettings())
    extension = path.with_name("routing-execution.json")
    if extension.is_file():
        extra = json.loads(extension.read_text(encoding="utf-8"))
        if not isinstance(extra, dict) or set(extra) - {
            "default_mode", "evaluator", "permission_preset",
        }:
            raise ValueError("Invalid routing execution settings")
        policy = RoutingSettings.model_validate({**policy.model_dump(), **extra})
    tracking = path.with_name("task-tracking.json")
    if tracking.is_file():
        extra = json.loads(tracking.read_text(encoding="utf-8"))
        if (not isinstance(extra, dict) or set(extra) != {"enabled"}
                or not isinstance(extra["enabled"], bool)):
            raise ValueError("Invalid task tracking settings")
        policy = policy.model_copy(update={"task_tracking_enabled": extra["enabled"]})
    return policy


def save_policy(path: Path, policy: RoutingSettings):
    """Purpose: Persist settings while older Cleo versions can still read the base policy."""
    from cleo.routing.catalog import atomic_json

    payload = policy.model_dump(mode="json")
    atomic_json(path.with_name("task-tracking.json"),
                {"enabled": payload.pop("task_tracking_enabled")})
    extension = {key: payload.pop(key) for key in (
        "default_mode", "evaluator",
    )}
    atomic_json(path.with_name("routing-execution.json"), extension)
    # Do not destroy a previous installation's custom settings when editing AA bindings.
    if path.is_file():
        previous = json.loads(path.read_text(encoding="utf-8"))
        payload.update({k: v for k, v in previous.items() if k in _RETIRED})
    atomic_json(path, payload)


def execution_mode(policy: RoutingSettings, manifest: dict | None = None) -> str:
    """Purpose: Resolve the host-owned session switch. Output: manual or automatic routing."""
    requested = ((manifest or {}).get("runtime_options") or {}).get("routing_mode")
    # The retired AA dispatcher switch has no bearing on Swarm.
    return requested or getattr(policy, "default_mode", "auto")
