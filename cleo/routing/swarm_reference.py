"""Local, advisory Artificial Analysis evidence for a Swarm coordinator."""

import shutil
from pathlib import Path

from cleo.routing.benchmarks import AA_SOURCE, CacheView
from cleo.routing.catalog import CandidateCatalog, candidate_id
from cleo.routing.context import reference_records
from cleo.routing.models import Candidate, CandidatePolicy

METRICS = {
    "coding": "artificial_analysis_coding_index",
    "bug_fix": "artificial_analysis_coding_index",
    "terminal": "artificial_analysis_agentic_index",
    "research": "artificial_analysis_intelligence_index",
    "analysis": "artificial_analysis_intelligence_index",
    "exploration": "artificial_analysis_agentic_index",
}

_SCORES = {*METRICS.values(), "coding_agent_index"}


def _variants(provider, model, overrides, runtime_effort):
    """Look up effort-specific bindings only for an independently configured model."""
    prefix = candidate_id(provider, model, None).removesuffix("default")
    variants = {
        None if suffix == "default" else suffix: policy
        for key, policy in overrides.items()
        if key.startswith(prefix) and (suffix := key.removeprefix(prefix))
    }
    if not variants or runtime_effort:
        variants.setdefault(runtime_effort, CandidatePolicy())
    return variants.items()


def _record(record):
    # Keep the prompt small and omit arbitrary names, evaluation keys and import metadata.
    result = record.model_dump(mode="json", exclude_none=True, include={
        "id", "family", "version", "effort", "input_usd_per_million",
        "output_usd_per_million", "output_tokens_per_second", "latency_seconds",
        "context_window",
    })
    result["scores"] = {key: value for key, value in record.scores.items()
                        if key in _SCORES and value is not None}
    return result


def _catalog(service, project):
    """Include checked model IDs even when the harness has no explicit model list."""
    state = getattr(service, "state_path", None)
    if not project or not state or not (state / "catalog.json").is_file():
        return {}
    catalog = CandidateCatalog(
        service.adapter, service.productivity, service.policy, state / "catalog.json",
    )
    models = {}
    for candidate in catalog.cached(project) or ():
        settings = service.productivity.providers.get(candidate.provider)
        if not settings or settings.type != candidate.backend or candidate.available is None:
            continue
        # A known unsupported variant should not reappear as an unchecked configured model.
        variants = models.setdefault(candidate.provider, {}).setdefault(candidate.model, [])
        if candidate.enabled:
            variants.append(candidate)
    return models


def _card(candidate, snapshot):
    grade, records, status = reference_records(candidate, snapshot)
    return {
        "provider": candidate.provider, "backend": candidate.backend, "model": candidate.model,
        "effort": candidate.effort, "tier": candidate.policy.tier, "available": candidate.available,
        "reference_grade": grade, "reference_status": status,
        "references": [_record(record) for record in records],
    }


def _local_providers(service, registered):
    """Include installed ACP presets before the first standalone session.

    Check executable paths only. Login and model support are still unknown.
    """
    providers = dict(getattr(getattr(service, "productivity", None), "providers", {}))
    for name, settings in getattr(service, "providers", {}).items():
        if (name in providers or name not in registered or not settings.enabled
                or settings.type != "acp"):
            continue
        path = None
        if name == "antigravity":
            from cleo.integrations.subscriptions import runtime_environment

            path = runtime_environment()["PATH"]
        if shutil.which(settings.options.command, path=path):
            providers[name] = settings
    return providers


def _cards(service, snapshot, overrides):
    registered = getattr(getattr(service, "adapter", None), "providers", ())
    providers = _local_providers(service, registered)
    parent = {}
    if getattr(service, "store", None) and getattr(service, "parent_session_id", None):
        parent = service.store.load_manifest(service.parent_session_id)
    runtime = parent.get("runtime_options") or {}
    catalog = _catalog(service, parent.get("cwd")) if providers and registered else {}
    for provider, settings in providers.items():
        if provider not in registered or not settings.enabled:
            continue
        current = runtime.get("model") if provider == parent.get("provider") else None
        checked = catalog.get(provider, {})
        models = [getattr(settings, "model", None), current, *getattr(settings, "models", ()),
                  *checked]
        backend = getattr(settings, "type", None)
        choices = dict.fromkeys(m for m in models if isinstance(m, str) and m.strip())
        if not choices:
            hint = {}
            if backend == "acp" and Path(settings.options.command).stem.lower() == "agy":
                hint["guidance"] = ("Local agy CLI (Gemini). Use ACP model and effort separately "
                                    "or the full model ID from agy models.")
            yield {"provider": provider, "backend": backend, "model": None, "effort": None,
                   "available": None, "reference_grade": "unmatched",
                   "reference_status": "provider_default", "references": [], **hint}
        for model in choices:
            if model in checked:
                for candidate in checked[model]:
                    yield _card(candidate, snapshot)
                continue
            active_effort = runtime.get("effort") if model == current else None
            for effort, binding in _variants(provider, model, overrides, active_effort):
                if not binding.enabled:
                    continue
                candidate = Candidate(
                    id=candidate_id(provider, model, effort), connection=f"harness:{provider}",
                    backend=backend or "unknown", provider=provider, model=model, effort=effort,
                    model_version=binding.model_version, harness_version=binding.harness_version,
                    policy=binding,
                )
                yield _card(candidate, snapshot)


def swarm_reference(service) -> dict:
    """Read the local cache even in manual mode. Never discover, refresh, evaluate or route."""
    cache = getattr(service, "benchmarks", None)
    view = cache.read() if cache else CacheView(error="benchmark_cache_missing")
    snapshot = view.snapshot
    policy = getattr(service, "policy", None)
    return {
        "advisory_only": True,
        "guidance": (
            "Honor explicit user choices. Otherwise choose by task fit. Configured models "
            "may be unavailable. Compare scores within the same family and index version. "
            "Family matches are approximate. API prices may differ from actual charges."
        ),
        "preference": getattr(policy, "preference", "quality"),
        "metrics": dict(METRICS),
        "benchmark": {
            "source": AA_SOURCE if snapshot and snapshot.source == AA_SOURCE else None,
            "source_kind": snapshot.source_kind if snapshot else None,
            "retrieved_at": snapshot.retrieved_at.isoformat() if snapshot else None,
            "stale": view.stale, "error": view.error,
        },
        "candidates": list(_cards(service, snapshot, getattr(policy, "candidates", {}))),
    }


def candidate_pairs(reference) -> set[tuple[str, str]]:
    """Return selectable harness and model IDs, excluding implicit provider defaults."""
    return {(card["provider"], card["model"]) for card in reference.get("candidates", ())
            if card.get("provider") and card.get("model") and card.get("available") is not False}
