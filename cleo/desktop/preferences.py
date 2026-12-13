"""User corrections to a single existing project preference, published in local Git."""

from pathlib import Path

from cleo.i18n import tr
from cleo.memory.markdown import Edit, apply_edits, parse_memory
from cleo.memory.paths import MEMORY_SPACES
from cleo.memory.repository import MemoryRepository, read_conflicts


def edit_preference(
    memory_root: Path, *, space: str, project: str, original: str, replacement: str | None,
) -> None:
    """Only explicit null removes an entry. Never treat a missing old value as an addition."""
    if (space not in MEMORY_SPACES or not isinstance(project, str) or project != project.strip()
            or project == "." or not isinstance(original, str) or not original.strip()):
        raise ValueError(tr("preferences.unavailable"))
    repository = MemoryRepository(memory_root)
    path = repository.path(space, project)
    if path.resolve() != path:
        raise ValueError(tr("preferences.unavailable"))
    before = repository.read(space, project)
    preferences = parse_memory(before).preferences
    review = path.with_name(".memory-review.json")
    if preferences.count(original) != 1 or any(
        original in group["preferences"] for group in read_conflicts(review, preferences)
    ):
        raise ValueError(tr("preferences.unavailable"))

    if replacement is not None and (
        not isinstance(replacement, str) or not replacement.strip()
        or replacement.splitlines() != [replacement] or "\0" in replacement
    ):
        raise ValueError(tr("preferences.invalid"))
    try:
        edit = Edit(old=original, new=replacement or "")
    except ValueError as error:
        raise ValueError(tr("preferences.invalid")) from error
    # Edit normalizes whitespace. Never retarget an edit to another line after normalization.
    if edit.old != original:
        raise ValueError(tr("preferences.unavailable"))
    if edit.new == original:
        return
    if edit.new in preferences:
        raise ValueError(tr("preferences.duplicate"))
    try:
        after = apply_edits(before, [edit])
    except ValueError as error:
        raise ValueError(tr("preferences.budget")) from error
    if edit.new and any(edit.new in group["preferences"]
                        for group in read_conflicts(review, parse_memory(after).preferences)):
        raise ValueError(tr("preferences.unavailable"))
    summary = "Remove project preference" if replacement is None else "Edit project preference"
    repository.publish(space, project, before, after, summary)
