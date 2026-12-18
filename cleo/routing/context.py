"""Match local AA observations for the model picker and Swarm planners."""
import re

from cleo.routing.benchmarks import match_record


def reference_records(candidate, snapshot):
    """Purpose: Separate calibrated matches from family references. Output: grade and records."""
    exact, status = match_record(candidate, snapshot)
    if exact:
        return "exact", [exact], status
    if snapshot is None:
        return "unmatched", [], "benchmark_missing"
    def normalized(value):
        """Purpose: Compare catalog identifiers without punctuation, never infer permissions."""
        return re.sub(r"[^a-z0-9]", "", value.casefold())

    model = normalized(candidate.model.split("[")[0])
    if model in {"default", "auto"}:
        return "unmatched", [], "mutable_alias_unmatched"
    aliases = {model, "claude" + model} if model in {"opus", "sonnet", "haiku"} else {model}
    references = [record for record in snapshot.records if record.family == "model"
                  and (normalized(record.slug) in aliases
                       or any(re.fullmatch(re.escape(alias) + r"\d.*", normalized(record.slug))
                              for alias in aliases if alias.startswith("claude")))
                  and record.effort in {None, candidate.effort}]
    # Multiple versions remain separate references, never a fabricated exact match.
    return ("family" if references else "unmatched", references[:3],
            "family_reference_not_exact_variant" if references else status)
