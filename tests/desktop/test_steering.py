import asyncio
from unittest.mock import AsyncMock

import pytest

from cleo.desktop.steering import SteeringRun, new_receipt, persist_receipt, recover_steers
from cleo.desktop.timeline import TimelineIndex
from cleo.harnesses.context import project
from cleo.harnesses.control import SteerRejected
from cleo.sessions.store import SessionStore


def fixture(tmp_path, mode="native", deliver=None):
    store = SessionStore(tmp_path / "memory")
    manifest = store.create_session(
        session_id="thread", space="productivity", project="workspace",
        provider="codex", owner_type="user",
    )
    store.append_events(session_id="thread", space="productivity", project="workspace", events=[
        {"id": "original", "type": "user_message", "actor": "user", "content": "original goal"},
    ])
    run = SteeringRun(store, manifest, "run", mode, AsyncMock(), deliver)
    run.bind_turn("original")
    return store, manifest, run


def test_native_delivery_is_ordered_and_retries_are_idempotent(tmp_path):
    async def scenario():
        entered, release = asyncio.Event(), asyncio.Event()
        calls = []

        async def deliver(text, native_id):
            calls.append((text, native_id))
            entered.set()
            await release.wait()

        store, manifest, run = fixture(tmp_path, deliver=deliver)
        run.native_ready("native-turn")
        try:
            await run.submit("one", "first")
            await asyncio.wait_for(entered.wait(), 2)
            await run.submit("two", "second")
            await run.submit("one", "first")
            assert calls == [("first", "native-turn")]
            release.set()
            await asyncio.wait_for(asyncio.shield(run.worker), 2)
            replay = await run.submit("one", "first")
            assert replay["steer"]["status"] == "received"
            assert calls == [("first", "native-turn"), ("second", "native-turn")]
            with pytest.raises(ValueError, match="另一条指令"):
                await run.submit("one", "changed")
            index = TimelineIndex(store, manifest)
            messages = index.page()["items"]
            assert [m["content"] for m in messages] == ["original goal", "first", "second"]
            records = project(store.read_events("thread"))
            assert [r["text"] for r in records if r["type"] == "user_message"] == [
                "original goal", "first", "second",
            ]
        finally:
            release.set()
            await run.close()
    asyncio.run(scenario())


def test_boundary_batch_preserves_all_input_without_duplicate_bubbles(tmp_path):
    async def scenario():
        deliver = AsyncMock()
        store, manifest, run = fixture(tmp_path, "boundary", deliver)
        await run.submit("one", "first")
        await run.submit("two", "second")
        assert (await run.submit("one", "first"))["steer"]["status"] == "queued"
        assert await run.next_boundary() == ("first\n\nsecond", ["one", "two"])
        assert run.records["one"]["status"] == "sending"
        store.append_events(session_id="thread", space="productivity", project="workspace", events=[
            {"id": "followup", "type": "user_message", "actor": "user",
             "content": "first\n\nsecond",
             "data": {"steer_ids": ["one", "two"]}},
        ])
        run.bind_turn("followup")
        await run.boundary_received()
        assert await run.next_boundary() is None
        await run.close()
        deliver.assert_not_awaited()
        messages = TimelineIndex(store, manifest).page()["items"]
        assert [m["content"] for m in messages] == ["original goal", "first", "second"]
        assert messages[-1]["steer"]["turnId"] == "followup"
        assert all(m["steer"]["status"] == "received" for m in messages[1:])
    asyncio.run(scenario())


def test_cancel_queued_and_inflight_receipts_never_retargets_them(tmp_path):
    async def scenario():
        entered = asyncio.Event()

        async def deliver(*_):
            entered.set()
            await asyncio.Event().wait()

        store, manifest, run = fixture(tmp_path, deliver=deliver)
        run.native_ready("native")
        await run.submit("one", "in flight")
        await asyncio.wait_for(entered.wait(), 2)
        await run.submit("two", "still queued")
        await asyncio.wait_for(run.close(), 2)
        assert run.records["one"]["status"] == "uncertain"
        assert run.records["two"]["status"] == "cancelled"
        assert (await run.submit("one", "in flight", retry=True))["steer"]["status"] == "uncertain"
        new_run = SteeringRun(store, manifest, "other-run", "native", AsyncMock(), AsyncMock())
        new_run.bind_turn("new-turn")
        with pytest.raises(ValueError, match="另一条指令"):
            await new_run.submit("one", "in flight")
        await new_run.close()
    asyncio.run(scenario())


@pytest.mark.parametrize("known_rejection", [True, False])
def test_only_a_confirmed_rejection_can_be_retried(tmp_path, known_rejection):
    async def scenario():
        failure = SteerRejected("temporary rejection", retryable=True) if known_rejection else (
            ConnectionError("acknowledgement lost")
        )
        deliver = AsyncMock(side_effect=[failure, None])
        _, _, run = fixture(tmp_path, deliver=deliver)
        run.native_ready("native")
        await run.submit("one", "instruction")
        await asyncio.wait_for(asyncio.shield(run.worker), 2)
        await run.submit("one", "instruction")
        assert deliver.await_count == 1
        await run.submit("one", "instruction", retry=True)
        if known_rejection:
            await asyncio.wait_for(asyncio.shield(run.worker), 2)
            assert deliver.await_count == 2
            assert run.records["one"]["status"] == "received"
        else:
            assert deliver.await_count == 1
            assert run.records["one"]["status"] == "uncertain"
        await run.close()
    asyncio.run(scenario())


def test_recovery_does_not_resend_queued_or_uncertain_messages(tmp_path):
    async def scenario():
        store, manifest, _ = fixture(tmp_path)
        for identifier, state in (("queued", "queued"), ("sending", "sending")):
            receipt = new_receipt(manifest, identifier, "old-run", identifier, "native")
            await persist_receipt(store, manifest, receipt, status=state)
        await recover_steers(store, manifest)
        receipts = TimelineIndex(store, manifest).steers()
        assert [r["status"] for r in receipts] == ["cancelled", "uncertain"]
        count = len(store.read_events("thread"))
        await recover_steers(store, manifest)
        assert len(store.read_events("thread")) == count
    asyncio.run(scenario())


def test_retry_recovers_a_saved_receipt_after_manifest_write_failure(tmp_path, monkeypatch):
    async def scenario():
        deliver = AsyncMock()
        store, _, run = fixture(tmp_path, deliver=deliver)
        run.native_ready("native")
        append = store.append_events
        failed = False

        def fail_after_append(**kwargs):
            nonlocal failed
            result = append(**kwargs)
            if not failed and kwargs["events"][0]["type"] == "steer":
                failed = True
                raise OSError("manifest write failed after durable append")
            return result

        monkeypatch.setattr(store, "append_events", fail_after_append)
        with pytest.raises(OSError, match="manifest write"):
            await run.submit("one", "must survive")
        deliver.assert_not_awaited()
        await run.submit("one", "must survive")
        await asyncio.wait_for(asyncio.shield(run.worker), 2)
        assert run.records["one"]["status"] == "received"
        deliver.assert_awaited_once_with("must survive", "native")
        await run.close()
    asyncio.run(scenario())


def test_same_request_id_cannot_race_with_different_content(tmp_path):
    async def scenario():
        store, manifest, _ = fixture(tmp_path)
        attempts = await asyncio.gather(*(
            persist_receipt(store, manifest, new_receipt(manifest, "same", "run", text, "native"))
            for text in ("one", "two")
        ), return_exceptions=True)
        assert len([r for r in attempts if isinstance(r, ValueError)]) == 1
        saved = TimelineIndex(store, manifest).steer("same")
        assert next(r for r in attempts if isinstance(r, dict))["text"] == saved["text"]
    asyncio.run(scenario())


@pytest.mark.parametrize("finish_first", [True, False])
def test_message_at_end_boundary_is_received_or_explicitly_rejected(tmp_path, finish_first):
    async def scenario():
        _, _, run = fixture(tmp_path, mode="boundary")
        async def submit():
            return await run.submit("one", "late input")
        operations = [run.next_boundary, submit] if finish_first else [submit, run.next_boundary]
        results = await asyncio.gather(*(operation() for operation in operations))
        receipt = results[1 if finish_first else 0]["steer"]
        continuation = results[0 if finish_first else 1]
        if continuation is None:
            assert receipt["status"] == "failed"
        else:
            assert continuation == ("late input", ["one"])
        await run.close()
    asyncio.run(scenario())


def test_messages_a_harness_reads_later_are_handed_over_together_and_settle_as_read(tmp_path):
    """Claude takes a message at once and reads it at its next tool result: the next message
    must not wait for that, or the model would read them one request apart."""
    async def scenario():
        loop = asyncio.get_running_loop()
        reads = []

        async def deliver(text, native_id):
            reads.append((text, loop.create_future()))
            return reads[-1][1]

        store, manifest, run = fixture(tmp_path, deliver=deliver)
        run.native_ready("native-turn")
        try:
            await run.submit("one", "first")
            await run.submit("two", "second")
            await asyncio.wait_for(asyncio.shield(run.worker), 2)
            assert [text for text, _ in reads] == ["first", "second"], "both handed over, in order"
            assert [run.records[key]["status"] for key in ("one", "two")] == ["sending", "sending"]

            for _, read in reads:
                read.set_result(None)
            await asyncio.wait_for(asyncio.gather(*run.confirming.values()), 2)
            assert [run.records[key]["status"] for key in ("one", "two")] == [
                "received", "received"]
            assert (await run.submit("one", "first"))["steer"]["status"] == "received"
            assert len(reads) == 2, "asking again hands nothing over again"
            records = project(store.read_events("thread"))
            assert [r["text"] for r in records if r["type"] == "user_message"] == [
                "original goal", "first", "second"]
        finally:
            await run.close()
    asyncio.run(scenario())


@pytest.mark.parametrize("ending,status", [
    ("run closes", "uncertain"),
    ("run stops", "uncertain"),
    ("turn ended unread", "uncertain"),
    ("harness refused", "failed"),
])
def test_message_a_harness_never_read_is_not_reported_received(tmp_path, ending, status):
    async def scenario():
        loop = asyncio.get_running_loop()
        reads = []

        async def deliver(text, native_id):
            reads.append(loop.create_future())
            return reads[-1]

        _, _, run = fixture(tmp_path, deliver=deliver)
        run.native_ready("native-turn")
        await run.submit("one", "in flight")
        await asyncio.wait_for(asyncio.shield(run.worker), 2)
        assert run.records["one"]["status"] == "sending"
        if ending == "run stops":
            run.stop_accepting()
        elif ending == "turn ended unread":
            reads[0].set_exception(RuntimeError("the turn ended before it read this message"))
        elif ending == "harness refused":
            reads[0].set_exception(SteerRejected("not taken", retryable=True))
            await asyncio.wait_for(asyncio.gather(*run.confirming.values()), 2)
            assert run.records["one"]["retryable"], "a known refusal may be sent again"
        await asyncio.wait_for(run.close(), 2)
        assert run.records["one"]["status"] == status
        assert not run.records["one"]["retryable"], "the run is over: nothing is offered again"
        assert len(reads) == 1
        again = await run.submit("one", "in flight", retry=True)
        assert again["steer"]["status"] == status and len(reads) == 1
    asyncio.run(scenario())


def test_boundary_images_stay_with_their_own_prompt(tmp_path):
    from pathlib import Path

    from cleo.desktop.steering import steer_attachments

    async def scenario():
        _, _, run = fixture(tmp_path, "boundary")
        picture = Path(__file__).resolve().parents[2] / "ui/public/cleo.png"
        chip = {"path": str(picture), "name": picture.name, "size": picture.stat().st_size,
                "mimeType": "image/png"}
        await run.submit("one", "check this", attachments=steer_attachments([chip]))
        await run.submit("two", "do not modify")
        text, ids = await run.next_boundary()
        assert ids == ["one", "two"]
        assert text == f"check this\n\nAttached local files:\n- {picture}\n\ndo not modify"
        assert run.batch_text == "check this\n\ndo not modify"
        assert run.batch_attachments == [chip]
        await run.boundary_received()
        assert not run.batch_attachments
        await run.close()

    asyncio.run(scenario())


@pytest.mark.parametrize("mode", ["native", "boundary"])
def test_missing_image_does_not_send_text_alone_or_drop_other_steers(tmp_path, mode):
    from cleo.desktop.steering import steer_attachments

    async def scenario():
        deliver = AsyncMock(return_value=None)
        _, _, run = fixture(tmp_path, mode, deliver)
        record = {"path": str(tmp_path / "lost.png"), "mimeType": "image/png", "size": 30}
        with pytest.raises(ValueError):
            steer_attachments([{**record, "mimeType": "text/plain"}])
        await run.submit("image", "look here", attachments=steer_attachments([record]))
        await run.submit("second", "continue")
        if mode == "native":
            run.native_ready("turn")
            await asyncio.wait_for(run.worker, 3)
            deliver.assert_awaited_once_with("continue", "turn")
        else:
            assert await run.next_boundary() == ("continue", ["second"])
            await run.boundary_received()
        assert run.records["image"]["status"] == "failed"
        assert run.records["second"]["status"] == "received"
        await run.close()

    asyncio.run(scenario())


@pytest.mark.parametrize("mode", ["native", "boundary"])
def test_corrupt_steer_cannot_block_the_next_message(tmp_path, mode, monkeypatch):
    import zlib
    from pathlib import Path

    from PIL import PngImagePlugin

    from cleo.desktop.steering import steer_attachments

    def corrupt(_image):
        raise zlib.error("corrupt compressed data")

    monkeypatch.setattr(PngImagePlugin.PngImageFile, "verify", corrupt)

    async def scenario():
        picture = Path(__file__).resolve().parents[2] / "ui/public/cleo.png"
        images = steer_attachments([{"path": str(picture), "mimeType": "image/png",
                                     "size": picture.stat().st_size}])
        deliver = AsyncMock(return_value=None)
        _, _, run = fixture(tmp_path, mode, deliver)
        await run.submit("bad", "do not send me alone", attachments=images)
        await run.submit("good", "still here")
        if mode == "native":
            run.native_ready("native")
            await asyncio.wait_for(run.worker, 3)
            deliver.assert_awaited_once_with("still here", "native")
        else:
            assert await run.next_boundary() == ("still here", ["good"])
            await run.boundary_received()
        assert run.records["bad"]["status"] == "failed"
        assert run.records["good"]["status"] == "received"
        await run.close()

    asyncio.run(scenario())


def test_stop_while_checking_an_image_settles_all_receipts(tmp_path, monkeypatch):
    from threading import Event

    async def scenario():
        _, _, run = fixture(tmp_path, mode="boundary")
        checking, finish = Event(), Event()

        def hold(_images):
            checking.set()
            assert finish.wait(4)

        monkeypatch.setattr("cleo.desktop.steering._check_images", hold)
        await run.submit("a", "inspect", attachments=[{"path": "sample.png"}])
        await run.submit("b", "follow up")
        boundary = asyncio.create_task(run.next_boundary())
        assert await asyncio.to_thread(checking.wait, 3)
        closing = asyncio.create_task(run.close())
        await asyncio.sleep(0)
        finish.set()
        assert await boundary is None
        await asyncio.wait_for(closing, 3)
        assert run.ready.is_set()
        assert [run.records[key]["status"] for key in ("a", "b")] == ["cancelled", "cancelled"]

    asyncio.run(scenario())


def test_boundary_does_not_merge_an_unconfirmed_batch_into_the_next(tmp_path):
    async def scenario():
        _, _, run = fixture(tmp_path, "boundary")
        await run.submit("a", "first")
        assert await run.next_boundary() == ("first", ["a"])
        await run.submit("b", "second")
        with pytest.raises(RuntimeError, match="acknowledgement"):
            await run.next_boundary()
        await run.boundary_received()
        assert await run.next_boundary() == ("second", ["b"])
        await run.boundary_received()
        await run.close()

    asyncio.run(scenario())
