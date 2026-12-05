"""The usage report: task ledgers summed over a period, by local day, offline."""

from datetime import UTC, datetime, timedelta, timezone

import pytest

from cleo.routing.catalog import atomic_json
from cleo.runtime import usage_report as module
from cleo.runtime.task_usage import task_usage
from cleo.runtime.usage_report import UsageReportCache, usage_report
from cleo.sessions.store import SessionStore

# Days are counted where the user is: eight hours ahead of the log's UTC timestamps.
ZONE = timezone(timedelta(hours=8))
NOW = datetime(2026, 3, 20, 15, 0, tzinfo=ZONE)


def local(day, hour=12, minute=0):
    """Purpose: A March 2026 local time as the log stores it. Output: UTC ISO text."""
    return datetime(2026, 3, day, hour, minute, tzinfo=ZONE).astimezone(UTC).isoformat()


@pytest.fixture
def clock(monkeypatch):
    """When sessions are made and written to, so a period can end at a fixed ``NOW``."""
    state = {"now": local(20)}
    monkeypatch.setattr("cleo.sessions.store.now_iso", lambda: state["now"])
    return state


@pytest.fixture
def store(tmp_path, clock):
    return SessionStore(tmp_path / "memory")


def conversation(store, session_id, *, provider="codex", space="productivity", project="demo",
                 parent=None, model="gpt-main", **manifest):
    store.create_session(session_id=session_id, space=space, project=project, provider=provider,
                         owner_type="user", parent_session_id=parent)
    return store.update_manifest(session_id, runtime_options={"model": model}, **manifest)


def write(store, session_id, *events):
    manifest = store.load_manifest(session_id)
    return store.append_events(session_id=session_id, space=manifest["space"],
                               project=manifest["project"], events=list(events))


def turn(at):
    return {"type": "user_message", "actor": "user", "content": "do it", "created_at": at}


def call(key, at, incoming=10, outgoing=2, **data):
    """A Claude-style per-call reading."""
    return {"type": "usage", "actor": "claude", "created_at": at, "data": {
        "call_id": key, "usage": {"input_tokens": incoming, "output_tokens": outgoing}, **data}}


def native(total, at, thread="native"):
    """A Codex cumulative reading: the thread's lifetime total so far."""
    return {"type": "status", "actor": "codex", "created_at": at, "data": {
        "provider": "codex", "provider_event_type": "thread/tokenUsage/updated",
        "payload": {"threadId": thread, "tokenUsage": {"total": {
            "totalTokens": total, "inputTokens": total - total // 10,
            "outputTokens": total // 10}}}}}


def reply(key, at, incoming=10, outgoing=2, model=None, usage=True):
    """An API reply as LangChain persists it."""
    data = {"id": key, "response_metadata": {"model_name": model} if model else {}}
    if usage:
        data["usage_metadata"] = {"input_tokens": incoming, "output_tokens": outgoing,
                                  "total_tokens": incoming + outgoing}
    return {"type": "assistant_message", "actor": "assistant", "created_at": at,
            "message": {"type": "ai", "data": data}}


def boundary(task, at, *, model="gpt-main", provider="codex", evaluation=None, abstract=None):
    return {"type": "task_boundary", "actor": "system", "created_at": at, "data": {
        "task_id": task, "number": 1, "decision": "new", "status": "confirmed", "model": model,
        "abstract": abstract, "provider": provider, "evaluation": evaluation or {"called": False}}}


def report(store, days=7, **options):
    return usage_report(store, days=days, now=NOW, tz=ZONE, **options)


def tokens(result, day):
    return next(item["tokens"] for item in result["days"] + result["previousDays"]
                if item["date"] == f"2026-03-{day:02d}")


def test_a_period_is_whole_local_days_and_an_event_counts_on_the_local_day_it_was_written(store):
    conversation(store, "c", provider="claude")
    # 23:30 and 00:30 local fall on one UTC date and two local days.
    write(store, "c", turn(local(18, 23, 20)), call("late", local(18, 23, 30), 100, 20),
          turn(local(19, 0, 20)), call("early", local(19, 0, 30), 30, 5))
    result = report(store, provider_types={"claude": "claude_sdk"})
    assert result["range"] == 7
    assert [item["date"] for item in result["days"]] == [
        f"2026-03-{day}" for day in range(14, 21)]
    assert tokens(result, 18) == {"codex": 0, "claude": 120, "api": 0, "other": 0}
    assert tokens(result, 19) == {"codex": 0, "claude": 35, "api": 0, "other": 0}
    assert tokens(result, 20) == dict.fromkeys(("codex", "claude", "api", "other"), 0)
    assert result["totals"] == {"tokens": 155, "referenceUsd": None, "tasks": 1}
    assert result["missingCalls"] == 0
    assert result["models"] == [{"source": "claude", "model": "gpt-main", "tokens": 155,
                                 "calls": 2, "referenceUsd": None}]
    with pytest.raises(ValueError):
        usage_report(store, days=14, now=NOW, tz=ZONE)
    with pytest.raises(ValueError):
        usage_report(store, days=True, now=NOW, tz=ZONE)


def test_a_cumulative_reading_adds_only_its_increase_to_the_day_it_arrived(store):
    conversation(store, "c")
    write(store, "c", turn(local(18, 23, 0)), native(100, local(18, 23, 30)),
          native(100, local(18, 23, 40)), native(250, local(19, 0, 30)),
          # One day before the period: it sets the baseline and is not counted again.
          )
    result = report(store)
    assert tokens(result, 18)["codex"] == 100 and tokens(result, 19)["codex"] == 150
    # The turn's notifications are one call, and none is missing on either day.
    assert result["models"][0]["calls"] == 1 and result["missingCalls"] == 0
    assert result["totals"]["tokens"] == 250

    conversation(store, "old")
    write(store, "old", turn(local(12)), native(1000, local(12)), turn(local(15)),
          native(1400, local(15)))
    result = report(store)
    # 2026-03-12 is in the period before: only the increase since belongs to this one.
    assert tokens(result, 15)["codex"] == 400 and tokens(result, 12)["codex"] == 1000
    assert result["totals"]["tokens"] == 650 and result["previous"]["tokens"] == 1000
    assert result["previous"]["tasks"] == 1 and result["totals"]["tasks"] == 2


def test_a_repeated_call_is_counted_once_and_native_usage_wins_over_its_bridge_copy(store):
    conversation(store, "c", provider="claude")
    bridge = reply("bridge", local(19), 500, 500)
    bridge["message"]["data"]["response_metadata"] = {"cleo_native_usage": True}
    write(store, "c", turn(local(19)), call("one", local(19), 10, 2), call("one", local(19), 10, 2),
          bridge)
    result = report(store, provider_types={"claude": "claude_sdk"})
    assert result["totals"]["tokens"] == 12 and result["models"][0]["calls"] == 1


def test_workers_and_evaluator_calls_belong_to_the_task_of_the_conversation_they_served(store):
    conversation(store, "root", project="cleo", title="Ship the report")
    evaluation = {"called": True, "model": "judge", "provider": "deepseek", "usage": {
        "total_tokens": 7, "input_tokens": 5, "output_tokens": 2}}
    write(store, "root", boundary("work_a", local(18), abstract="first goal"),
          {"type": "task_title", "actor": "system", "created_at": local(18),
           "data": {"task_id": "work_a", "title": "Usage report"}},
          turn(local(18)), native(100, local(18)),
          boundary("work_b", local(19), evaluation=evaluation, abstract="second goal"),
          turn(local(19)), native(130, local(19)))
    store.update_manifest("root", usage_task_id="work_b")
    # A worker keeps the task it was delegated under, whatever the conversation does next.
    conversation(store, "worker", parent="root", provider="claude", model="claude-worker",
                 usage_task_id="work_a", routing_task_id="task_1")
    write(store, "worker", turn(local(19)), call("w", local(19), 40, 10))
    atomic_json(store.memory_root / ".routing/tasks/task_1.json", {
        "task_id": "task_1", "parent_session_id": "root", "usage_task_id": "work_a",
        "created_at": local(19), "evaluator": {
            "status": "completed", "called": True, "model": "judge", "backend": "api",
            "usage": {"total_tokens": 9, "input_tokens": 6, "output_tokens": 3}}})
    # A record whose conversation is gone, and one whose evaluator never ran, add nothing.
    atomic_json(store.memory_root / ".routing/tasks/task_2.json", {
        "task_id": "task_2", "parent_session_id": "deleted", "created_at": local(19),
        "evaluator": {"status": "completed", "called": True, "usage": {"total_tokens": 99}}})
    atomic_json(store.memory_root / ".routing/tasks/task_3.json", {
        "task_id": "task_3", "parent_session_id": "root", "created_at": local(19),
        "evaluator": {"status": "not_started", "called": False}})
    result = report(store, provider_types={"codex": "codex_sdk", "claude": "claude_sdk"})
    assert result["totals"]["tokens"] == 130 + 50 + 7 + 9 and result["totals"]["tasks"] == 2
    assert tokens(result, 19) == {"codex": 30, "claude": 50, "api": 16, "other": 0}
    first, second = result["tasks"]
    assert (first["title"], first["tokens"], first["threadId"]) == ("Usage report", 159, "root")
    assert (first["source"], first["model"], first["project"]) == ("codex", "gpt-main", "cleo")
    assert first["lastUsedAt"] == local(19)
    # Without a label a task is named by its abstract.
    assert (second["title"], second["tokens"]) == ("second goal", 37)
    assert {(row["source"], row["model"]): row["tokens"] for row in result["models"]} == {
        ("codex", "gpt-main"): 130, ("claude", "claude-worker"): 50, ("api", "judge"): 16}
    # The same parts as the conversation's own ledger, task by task.
    ledger = task_usage(store, "root")
    assert ledger["total"] == second["tokens"]
    assert ledger["history"][0]["total"] == first["tokens"]


def test_history_from_before_task_tracking_stays_a_task_of_its_own(store):
    conversation(store, "root", title="Long conversation")
    write(store, "root", turn(local(17)), native(200, local(17)), turn(local(17, 13)),
          boundary("work_a", local(18), abstract="tracked goal"), turn(local(18)),
          native(260, local(18)))
    store.update_manifest("root", usage_task_id="work_a")
    result = report(store)
    assert result["totals"]["tokens"] == 260 and result["totals"]["tasks"] == 2
    # The earlier history is named by the conversation and shown under its selected model.
    assert [(task["title"], task["tokens"], task["model"]) for task in result["tasks"]] == [
        ("Long conversation", 200, "gpt-main"), ("tracked goal", 60, "gpt-main")]
    # The second turn before tracking reported nothing: one call missing, as its ledger says.
    ledger = task_usage(store, "root")
    assert (ledger["total"], ledger["history"][0]["total"]) == (60, 200)
    assert result["missingCalls"] == ledger["missingCalls"] + ledger["history"][0][
        "missingCalls"] == 1


def test_a_conversation_without_boundaries_is_one_task_named_by_the_conversation(store):
    conversation(store, "root", space="non_productivity", project="general", provider="cleo",
                 model="deepseek-chat", title="Explain the homework")
    write(store, "root", turn(local(19)), reply("a", local(19), 10, 2, "deepseek-chat-0324"),
          turn(local(20, 9)), reply("b", local(20, 9), 20, 4, "deepseek-chat-0324"))
    store.update_manifest("root", runtime_options={
        "model": "deepseek-chat", "chat_profile": {"backend": "api", "provider": "deepseek"}})
    conversation(store, "child", parent="root", provider="gemini", model="gemini-pro")
    write(store, "child", turn(local(20, 10)), call("g", local(20, 10), 5, 1))
    result = report(store, conversation_title=lambda manifest: manifest["title"].upper())
    assert result["totals"] == {"tokens": 42, "referenceUsd": None, "tasks": 1}
    assert result["tasks"] == [{
        "threadId": "root", "title": "EXPLAIN THE HOMEWORK", "project": "", "source": "api",
        "model": "deepseek-chat-0324", "tokens": 42, "referenceUsd": None,
        "lastUsedAt": local(20, 10)}]
    # A harness that is neither Codex nor Claude is shown as other.
    assert tokens(result, 20) == {"codex": 0, "claude": 0, "api": 24, "other": 6}
    assert task_usage(store, "root")["total"] == 42

    # A chat conversation that kept no connection snapshot follows the reader it is given.
    conversation(store, "plain", space="non_productivity", project="general", provider="cleo")
    write(store, "plain", turn(local(20, 11)), native(60, local(20, 11)))
    result = report(store, chat_backend=lambda manifest: "codex")
    assert tokens(result, 20)["codex"] == 60
    assert tokens(report(store), 20)["other"] == 66


def test_unknown_usage_stays_unknown_and_is_counted_as_missing(store):
    conversation(store, "silent", title="Cancelled early")
    write(store, "silent", turn(local(19)), {"type": "session_cancelled", "actor": "system",
                                             "created_at": local(19)})
    result = report(store)
    assert result["totals"] == {"tokens": None, "referenceUsd": None, "tasks": 1}
    assert result["missingCalls"] == 1 and result["models"] == []
    assert all(sum(day["tokens"].values()) == 0 for day in result["days"])
    assert result["tasks"][0]["tokens"] is None and result["tasks"][0]["lastUsedAt"] is None
    assert result["previous"] == {"tokens": None, "referenceUsd": None, "tasks": 0}

    # Beside a task that reported, the sum is what was reported and the silent call is disclosed.
    conversation(store, "api", space="non_productivity", project="general", provider="cleo")
    write(store, "api", turn(local(19)), reply("lost", local(19), usage=False),
          reply("kept", local(19), 10, 2))
    result = report(store)
    assert result["totals"]["tokens"] == 12 and result["missingCalls"] == 2
    assert [task["tokens"] for task in result["tasks"]] == [12, None]


def test_reference_usd_is_known_only_when_every_reported_model_can_be_priced(store):
    atomic_json(store.memory_root / ".routing/catalog.json", {"candidates": [{
        "id": "main", "connection": "codex", "provider": "codex", "backend": "codex",
        "model": "gpt-main", "policy": {"input_usd_per_million": 2,
                                        "output_usd_per_million": 10}}]})
    conversation(store, "priced")
    write(store, "priced", turn(local(19)), native(1_000_000, local(19)))
    conversation(store, "reported", provider="claude", model="claude-main")
    write(store, "reported", turn(local(19)), call("r", local(19), 10, 2, total_cost_usd=0.25))
    conversation(store, "silent")
    write(store, "silent", turn(local(19)))
    result = report(store, provider_types={"claude": "claude_sdk"})
    # 900k input at $2 and 100k output at $10 per million; then the harness's own figure.
    assert result["totals"]["referenceUsd"] == pytest.approx(2.8 + 0.25)
    assert {row["model"]: row["referenceUsd"] for row in result["models"]} == {
        "gpt-main": pytest.approx(2.8), "claude-main": pytest.approx(0.25)}
    assert [task["referenceUsd"] for task in result["tasks"]] == [
        pytest.approx(2.8), pytest.approx(0.25), None]

    conversation(store, "unpriced", model="gpt-unlisted")
    write(store, "unpriced", turn(local(19)), native(500, local(19)))
    result = report(store, provider_types={"claude": "claude_sdk"})
    assert result["totals"]["tokens"] == 1_000_512 and result["totals"]["referenceUsd"] is None
    assert {row["model"]: row["referenceUsd"] for row in result["models"]}["gpt-unlisted"] is None
    # The period before has no reported tokens to price.
    assert result["previous"]["referenceUsd"] is None


def test_the_period_before_is_summed_alike_and_shown_only_as_far_back_as_history_goes(
    store, clock,
):
    clock["now"] = local(9)
    conversation(store, "early", provider="claude", title="Before")
    write(store, "early", turn(local(9)), call("p", local(9), 100, 20))
    clock["now"] = local(16)
    write(store, "early", turn(local(16)), call("c", local(16), 30, 6))
    result = report(store, provider_types={"claude": "claude_sdk"})
    assert result["totals"] == {"tokens": 36, "referenceUsd": None, "tasks": 1}
    assert result["previous"] == {"tokens": 120, "referenceUsd": None, "tasks": 1}
    # The period before runs 03-07..03-13; nothing existed before 03-09.
    assert [day["date"] for day in result["previousDays"]] == [
        f"2026-03-{day:02d}" for day in range(9, 14)]
    assert tokens(result, 9)["claude"] == 120
    # Over thirty days both readings are in this period, and history starts within it.
    month = report(store, days=30, provider_types={"claude": "claude_sdk"})
    assert month["totals"]["tokens"] == 156 and month["previousDays"] == []
    assert len(month["days"]) == 30 and month["days"][0]["date"] == "2026-02-19"
    assert month["previous"] == {"tokens": None, "referenceUsd": None, "tasks": 0}

    # A conversation last written to before the earlier period began is not read at all.
    clock["now"] = datetime(2026, 2, 1, tzinfo=ZONE).astimezone(UTC).isoformat()
    conversation(store, "ancient")
    write(store, "ancient", turn(clock["now"]), native(900, clock["now"]))
    read = []
    original = module._read_events
    module._read_events = lambda store, manifest: read.append(manifest["id"]) or original(
        store, manifest)
    try:
        result = report(store, provider_types={"claude": "claude_sdk"})
    finally:
        module._read_events = original
    assert read == ["early"] and result["totals"]["tokens"] == 36
    assert [day["date"] for day in result["previousDays"]][0] == "2026-03-07"


def test_a_conversation_is_read_again_only_after_it_changes(store, clock, monkeypatch):
    conversation(store, "a")
    write(store, "a", turn(local(19)), native(100, local(19)))
    conversation(store, "b")
    write(store, "b", turn(local(19)), native(50, local(19)))
    read = []
    original = module._read_events
    monkeypatch.setattr(module, "_read_events", lambda store, manifest: read.append(
        manifest["id"]) or original(store, manifest))
    cache = UsageReportCache()
    assert report(store, cache=cache)["totals"]["tokens"] == 150
    assert sorted(read) == ["a", "b"]
    # Another period, or the same one again, reads no log.
    assert report(store, days=30, cache=cache)["totals"]["tokens"] == 150
    assert report(store, cache=cache)["totals"]["tokens"] == 150
    assert sorted(read) == ["a", "b"]
    clock["now"] = local(20, 14)
    write(store, "b", turn(local(20)), native(80, local(20)))
    assert report(store, cache=cache)["totals"]["tokens"] == 180
    assert sorted(read) == ["a", "b", "b"]
    # A deleted conversation drops out of the report and of the cache.
    store.delete_session("a")
    assert report(store, cache=cache)["totals"]["tokens"] == 80
    assert set(cache.sessions) == {"b"}


def test_reading_only_the_lines_that_matter_gives_the_same_report_as_the_whole_log(
    store, monkeypatch,
):
    noise = {"type": "tool_result", "actor": "codex", "created_at": local(19),
             "content": 'output mentioning "usage" and tokenUsage ' * 400,
             "data": {"payload": {"text": "x" * 4000}}}
    conversation(store, "root", title="Mixed")
    write(store, "root", boundary("work_a", local(13), abstract="goal"), turn(local(13)), noise,
          native(300, local(13)), noise, turn(local(19, 23, 50)), native(420, local(19, 23, 55)),
          native(700, local(20, 0, 5)), noise)
    conversation(store, "chat", space="non_productivity", project="notes", provider="cleo")
    write(store, "chat", turn(local(18)), reply("a", local(18), 10, 2, "model-0324"), noise,
          reply("b", local(18), usage=False), turn(local(20, 1)),
          reply("c", local(20, 1), 7, 1, "model-0324"))
    conversation(store, "worker", parent="root", provider="claude", usage_task_id="work_a")
    write(store, "worker", turn(local(19)), noise, call("w", local(19), 40, 10), noise)
    filtered = [report(store, days=days) for days in (7, 30)]
    kept = module.usage_events(store._events.path("productivity", "demo", "root"))
    assert len(kept) < len(store.read_events("root")) and noise["content"] not in str(kept)
    monkeypatch.setattr(module, "_read_events",
                        lambda store, manifest: store.read_events(manifest["id"]))
    assert [report(store, days=days) for days in (7, 30)] == filtered
    assert filtered[0]["totals"]["tokens"] == 400 + 50 + 20 and filtered[0]["missingCalls"] == 1
