"""User-owned execution presets shared by desktop and routed workers."""

PRESET_LABELS = {"ask": "请求批准", "review": "帮我审批", "full": "完全访问"}
# Only these harnesses have a native mode that can hold a workflow step or worker to reading.
READ_ONLY = {
    "codex_sdk": {"sandbox": "read-only", "approval_mode": "deny_all"},
    "claude_sdk": {"approval_mode": "plan"},
    "antigravity_sdk": {"approval_mode": "deny_all"},
}
NATIVE_PRESETS = {
    "codex_sdk": {
        "ask": {"sandbox": "workspace-write", "approval_mode": "user"},
        "review": {"sandbox": "workspace-write", "approval_mode": "auto_review"},
        "full": {"sandbox": "full-access", "approval_mode": "deny_all"},
    },
    "claude_sdk": {
        "ask": {"approval_mode": "default"},
        "review": {"approval_mode": "auto"},
        "full": {"approval_mode": "bypassPermissions"},
    },
    "antigravity_sdk": {
        "ask": {"approval_mode": "user"},
        "full": {"approval_mode": "auto_allow"},
    },
}


def native_permissions(backend, preset, support=None):
    """Purpose: Map an explicit user preset without inventing backend capabilities.

    Input: Harness type, semantic preset and cached native restrictions.
    Output: Native session options; raises when no supported equivalent exists.
    """
    options = NATIVE_PRESETS.get(backend, {}).get(preset)
    if options is None:
        raise ValueError(f"{backend} 不支持统一权限档位 {PRESET_LABELS.get(preset, preset)}")
    for field, value in options.items():
        category = "access" if field == "sandbox" else "approval"
        reason = (support or {}).get(category, {}).get(value)
        if reason:
            raise ValueError(f"{backend} 权限不可用：{reason}")
    return dict(options)


def routing_preset(policy, manifest):
    """Purpose: Keep a running delegation on the host's captured user authorization.

    Input: Routing policy and parent manifest. Output: Explicit preset or inherit.
    """
    from cleo.routing.models import execution_mode

    if execution_mode(policy, manifest) != "auto":
        return "inherit"
    if manifest.get("routing_permission_run_id") is not None:
        return manifest.get("routing_permission_preset")
    return policy.permission_preset


def _configured_permissions(settings):
    """Native permissions for sessions whose launch options have not been persisted yet."""
    options = settings.options
    if settings.type == "codex_sdk":
        return {"sandbox": options.sandbox, "approval_mode": options.approval_mode}
    if settings.type == "claude_sdk":
        return {"approval_mode": options.permission_mode}
    if settings.type == "acp":
        return {"approval_mode": "auto_allow" if options.auto_approve else "deny_all"}
    return {"approval_mode": options.approval_mode}


def _read_only(kind, options):
    return (options.get("sandbox") == "read-only" or options.get("approval_mode") == "plan"
            or (kind == "antigravity_sdk" and options.get("approval_mode") == "deny_all"))


def worker_permissions(productivity, parent, provider):
    """Carry the live parent permissions across harnesses, independent of route selection.

    A worker can choose a different model. It cannot choose its own permission preset.
    An API chat has no native sandbox, so it starts with the host's preset or asks.
    """
    source = productivity.providers.get(parent["provider"])
    target = productivity.providers[provider]
    kind = target.type
    current = parent.get("runtime_options") or {}
    if source is None and parent["provider"] != "cleo":
        raise ValueError("Parent permissions unavailable")
    native = _configured_permissions(source) if source else {}
    native.update({key: current[key] for key in ("approval_mode", "sandbox") if current.get(key)})
    if (_read_only(source.type if source else None, native)
            or (parent["provider"] != provider
                and _read_only(kind, _configured_permissions(target)))):
        if kind not in READ_ONLY:
            raise ValueError("The requested harness cannot enforce read-only access")
        return dict(READ_ONLY[kind])
    if source and source.type == kind:
        return native

    preset = parent.get("routing_permission_preset") or "ask"
    if source:
        preset = next((name for name, options in NATIVE_PRESETS.get(source.type, {}).items()
                       if options == native), "ask")
        if native["approval_mode"] == "auto_allow":
            preset = "full"
    if kind == "acp":
        return {"approval_mode": "auto_allow" if preset == "full" else "user"}
    presets = NATIVE_PRESETS[kind]
    return dict(presets.get(preset) or presets["ask"])
