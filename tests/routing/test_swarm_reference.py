"""Swarm can consult local AA evidence with no route, API call or hidden model choice."""

import asyncio
import json
from datetime import timedelta
from types import SimpleNamespace

import pytest

from cleo.config.settings import ClaudeHarnessSettings, CodexHarnessSettings
from cleo.routing.benchmarks import BenchmarkRecord, BenchmarkSnapshot
from cleo.routing.catalog import CandidateCatalog, atomic_json, candidate_id
from cleo.routing.models import BenchmarkBinding, CandidatePolicy, utcnow
from cleo.routing.swarm_reference import candidate_pairs, swarm_reference


def test_bound_user_choice_bypasses_aa_and_catalog(service_factory, monkeypatch):
    from cleo.routing.tools import tool_functions

    service, _ = service_factory()
    service.selection = {"provider": "strong", "model": "explicit-new-model"}
    monkeypatch.setattr(service.benchmarks, "read", lambda: pytest.fail("AA read for user choice"))
    reference_tool, *_ = tool_functions(lambda: "parent", lambda _: service)
    result = asyncio.run(reference_tool())
    assert result["user_selection"] == service.selection
    assert not candidate_pairs(result)


def test_offline_reference_respects_bindings_without_enabling_routing(service_factory):
    service, providers = service_factory(policy={
        "enabled": False, "strategy": "evaluator", "preference": "latency",
    })
    exact = service.policy.candidates[candidate_id("economy", "fixture-model", "high")]
    exact.model_version = "v2"
    exact.benchmark = BenchmarkBinding(record_id="bound", model_version="v2", effort="high")
    snapshot = BenchmarkSnapshot(
        source_kind="local_import", retrieved_at=utcnow(),
        source="https://private.example/import?key=private-value",
        records=[
            BenchmarkRecord(
                id="bound", name="private-value", slug="fixture-model", effort="high",
                version="4.3", scores={"artificial_analysis_coding_index": 87, "private-value": 8},
                input_usd_per_million=2, output_tokens_per_second=120,
            ),
            BenchmarkRecord(id="unused", name="Other", slug="not-installed", version="4.3"),
        ],
    )
    atomic_json(service.benchmarks.path, snapshot.model_dump(mode="json"))
    reference = swarm_reference(service)
    assert reference["advisory_only"] and "enabled" not in service.policy.model_dump()
    assert reference["preference"] == "latency"
    assert not reference["benchmark"]["stale"] and reference["benchmark"]["error"] is None
    first, second = reference["candidates"]
    assert first["reference_grade"] == "exact" and second["reference_grade"] == "family"
    assert first["effort"] == "high" and second["tier"] == "strong"
    record, = first["references"]
    assert record["scores"] == {reference["metrics"]["coding"]: 87}
    assert record["output_tokens_per_second"] == 120 and record["input_usd_per_million"] == 2
    assert "private-value" not in json.dumps(reference)
    assert candidate_pairs(reference) == {("economy", "fixture-model"), ("strong", "fixture-model")}
    assert not any(provider.discoveries or provider.prompts for provider in providers)
    assert not (service.state_path / "catalog.json").exists()
    exact.model_version = "v3"
    assert swarm_reference(service)["candidates"][0]["reference_grade"] == "family"


@pytest.mark.parametrize("error", ["benchmark_cache_missing", "benchmark_cache_invalid"])
def test_no_benchmark_does_not_remove_candidates_or_refresh(service_factory, error):
    service, _ = service_factory()
    if error.endswith("invalid"):
        atomic_json(service.benchmarks.path, {"malformed": "private-value"})
    before = list(service.state_path.glob("*"))
    reference = swarm_reference(service)
    assert reference["benchmark"]["error"] == error and reference["benchmark"]["stale"]
    assert all(card["reference_grade"] == "unmatched" and not card["references"]
               for card in reference["candidates"])
    assert len(candidate_pairs(reference)) == 2
    assert list(service.state_path.glob("*")) == before
    assert "private-value" not in json.dumps(reference)


def test_stale_reference_retains_timestamp_and_separates_harness_from_model(service_factory):
    service, _ = service_factory()
    snapshot = BenchmarkSnapshot(source_kind="official_api",
                                 retrieved_at=utcnow() - timedelta(days=2),
                                 records=[BenchmarkRecord(
                                     id="agent", slug="fixture-model", name="Agent",
                                     family="coding_agent", harness="claude_sdk", effort="high",
                                     harness_version="v2", version="4.3",
                                     scores={"coding_agent_index": 89})])
    atomic_json(service.benchmarks.path, snapshot.model_dump(mode="json"))
    for override in service.policy.candidates.values():
        override.harness_version, override.model_version = "v2", "v1"
        override.benchmark = BenchmarkBinding(
            record_id="agent", family="coding_agent", harness="claude_sdk",
            harness_version="v2", effort="high", model_version="v1",
        )
    service.productivity.providers["strong"] = ClaudeHarnessSettings(model="fixture-model")
    reference = swarm_reference(service)
    assert reference["benchmark"]["stale"]
    assert reference["benchmark"]["retrieved_at"] == snapshot.retrieved_at.isoformat()
    wrong, right = reference["candidates"]
    assert wrong["reference_grade"] == "unmatched" and not wrong["references"]
    assert right["reference_grade"] == "exact"
    assert right["references"][0]["scores"] == {"coding_agent_index": 89}


def test_model_ids_come_only_from_configured_registered_harnesses_and_runtime(service_factory):
    service, _ = service_factory()
    service.store.update_manifest("parent", provider="economy",
                                  runtime_options={"model": "active", "effort": "low"})
    service.productivity.providers.update({
        "economy": CodexHarnessSettings(model="a/b@v2", models=["b", "b", "a/b@v2", "off"]),
        "strong": ClaudeHarnessSettings(),
        "unregistered": CodexHarnessSettings(),
    })
    service.policy.candidates.update({
        candidate_id("economy", "a/b@v2", "high"): CandidatePolicy(),
        candidate_id("economy", "off", None): CandidatePolicy(enabled=False),
    })
    reference = swarm_reference(service)
    assert candidate_pairs(reference) == {
        ("economy", "a/b@v2"), ("economy", "active"), ("economy", "b"),
    }
    assert [(card["model"], card["effort"]) for card in reference["candidates"]] == [
        ("a/b@v2", "high"), ("active", "low"), ("b", None), (None, None),
    ]
    service.productivity.providers["economy"].enabled = False
    assert candidate_pairs(swarm_reference(service)) == set()
    assert candidate_pairs(swarm_reference(SimpleNamespace())) == set()


@pytest.mark.parametrize("change", ["account", "config", "workspace", "expired", "invalid"])
def test_previously_checked_models_are_local_and_scoped(service_factory, change):
    service, providers = service_factory()
    providers[0].availability_identity = "first-account"
    # The cached discovery must be the only source of fixture-model for this provider.
    service.productivity.providers["economy"].model = "configured"
    service.store.update_manifest("parent", runtime_options={"model": "configured"})
    catalog = CandidateCatalog(
        service.adapter, service.productivity, service.policy, service.state_path / "catalog.json",
    )
    cwd = service.store.load_manifest("parent")["cwd"]
    asyncio.run(catalog.list(cwd))
    cached = swarm_reference(service)
    assert ("economy", "fixture-model") in candidate_pairs(cached)
    assert ("economy", "configured") in candidate_pairs(cached)
    assert "first-account" not in json.dumps(cached)
    if change == "account":
        providers[0].availability_identity = "second-account"
    elif change == "config":
        service.productivity.providers["strong"].model = "other"
    elif change == "workspace":
        service.store.update_manifest("parent", cwd=cwd + "/other")
    elif change == "expired":
        payload = json.loads(catalog.path.read_text())
        payload["checked_at"] = (utcnow() - timedelta(days=1)).isoformat()
        atomic_json(catalog.path, payload)
    else:
        catalog.path.write_text("invalid")
    updated = swarm_reference(service)
    assert ("economy", "fixture-model") not in candidate_pairs(updated)
    assert ("economy", "configured") in candidate_pairs(updated)
    assert all(provider.discoveries == 1 and not provider.prompts for provider in providers)


def test_negative_account_evidence_wins_over_configured_alias(service_factory):
    service, providers = service_factory()
    providers[0].availability_identity = "first-account"
    providers[1].availability_identity = "other-account"
    catalog = CandidateCatalog(
        service.adapter, service.productivity, service.policy, service.state_path / "catalog.json",
    )
    cwd = service.store.load_manifest("parent")["cwd"]
    first, _ = asyncio.run(catalog.list(cwd))
    catalog.availability.record(first.availability_scope, first.model, first.effort,
                                available=False, reason="model_unsupported")
    assert candidate_pairs(swarm_reference(service)) == {("strong", "fixture-model")}
    assert all(provider.discoveries == 1 for provider in providers)


def test_installed_builtin_acp_is_visible_without_discovery(service_factory, monkeypatch):
    from cleo.desktop.task_harnesses import task_providers
    from cleo.integrations import subscriptions

    service, providers = service_factory()
    service.providers = task_providers(service.productivity)
    for name in ("antigravity", "kimi", "gemini", "qwen"):
        service.adapter.register(type(providers[0])(name))
    service.providers["qwen"].enabled = False
    monkeypatch.setattr(subscriptions, "_runtime_path", lambda: "/gui")
    installed = {("agy", "/gui"), ("kimi", None), ("qwen", None)}
    monkeypatch.setattr("shutil.which", lambda command, path=None:
                        command if (command, path) in installed else None)
    cards = {c["provider"]: c for c in swarm_reference(service)["candidates"]}
    assert set(cards) == {"economy", "strong", "antigravity", "kimi"}
    assert cards["antigravity"]["model"] is None
    assert cards["antigravity"]["available"] is None
    assert "antigravity" not in service.productivity.providers
    assert "agy" in cards["antigravity"]["guidance"]
    assert not any(p.discoveries for p in providers)
