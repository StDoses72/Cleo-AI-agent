"""Recoverable session status changes shared by chat and development tasks."""

from datetime import UTC, datetime

from cleo.sessions.ports import SessionRepository


def set_archived(store: SessionRepository, session_id: str, archived: bool) -> None:
    """Keep the previous outcome, error and sidebar ordering through archive and undo."""
    manifest = store.load_manifest(session_id)
    previous = manifest["status"]
    if (previous == "archived") == archived:
        return
    store.append_events(
        space=manifest["space"], project=manifest["project"], session_id=session_id,
        events=[{
            "type": "session_archived" if archived else "session_unarchived",
            "actor": "system", "data": {"previous_status": previous},
        }],
        manifest_updates={
            # Older /archive records have no saved status.
            "status": "archived" if archived else manifest.get("pre_archive_status") or "closed",
            "pre_archive_status": previous if archived else None,
            "archived_at": datetime.now(UTC).isoformat() if archived else None,
        },
    )
