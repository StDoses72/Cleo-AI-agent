"""Run-bound steering receipts and delivery; never replay an uncertain submission."""

from __future__ import annotations

import asyncio
import logging
import struct
import zlib
from datetime import UTC, datetime
from pathlib import Path

from cleo.desktop.projection import attachment_records, steer_item
from cleo.desktop.timeline import TimelineIndex
from cleo.harnesses.control import SteerRejected, SteerViaPaths
from cleo.harnesses.guidance import with_local_files
from cleo.i18n import tr

_IMAGE_FORMATS = {"image/png": "PNG", "image/jpeg": "JPEG", "image/webp": "WEBP",
                  "image/gif": "GIF"}


def steer_attachments(attachments):
    """Use the desktop's local attachment records, never inline file contents."""
    if attachments is None:
        return []
    if not isinstance(attachments, list) or len(attachments) > 20:
        raise ValueError(tr("steering.invalid_images"))
    for item in attachments:
        path = item.get("path") if isinstance(item, dict) else None
        if (not isinstance(path, str) or not Path(path).is_absolute()
                or any(ch in path for ch in ("\0", "\r", "\n"))):
            raise ValueError(tr("steering.invalid_images"))
    records = attachment_records(attachments)
    if any(item["mimeType"] not in _IMAGE_FORMATS or not 0 < item["size"] <= 50 * 1024 * 1024
           for item in records):
        raise ValueError(tr("steering.invalid_images"))
    return records


def _check_images(images):
    """A queued file may have changed or disappeared since it was attached."""
    from PIL import Image

    for image in images:
        path = Path(image["path"])
        try:
            if not path.is_file() or path.stat().st_size != image["size"]:
                raise ValueError
            with Image.open(path, formats=[_IMAGE_FORMATS[image["mimeType"]]]) as opened:
                opened.verify()
        except (OSError, ValueError, SyntaxError, EOFError, struct.error, zlib.error,
                Image.DecompressionBombError) as error:
            raise SteerRejected(tr("steering.image_unavailable", p0=path.name)) from error


def check_identity(receipt, run_id, text, attachments):
    if (receipt["runId"] != run_id or receipt["text"] != text
            or receipt.get("attachments", []) != (attachments or [])):
        raise ValueError(tr("service.this_request_id_was_already_used_by_another_inst"))


def validate_steer(request_id, run_id, text):
    for identifier in (request_id, run_id):
        if not isinstance(identifier, str) or not 1 <= len(identifier) <= 128:
            raise ValueError(tr("steering.the_steering_message_is_missing_a_valid_request"))
    if not isinstance(text, str) or not text.strip() or len(text.encode()) > 64_000:
        raise ValueError(tr("steering.enter_an_additional_instruction_no_larger_than_6"))


def new_receipt(manifest, request_id, run_id, text, mode, turn_id=None, *, attachments=None):
    return {
        "id": request_id, "threadId": manifest["id"], "runId": run_id,
        "turnId": turn_id, "text": text, "mode": mode, "status": "queued",
        **({"attachments": attachments} if attachments else {}),
        "revision": -1, "retryable": False, "createdAt": datetime.now(UTC).isoformat(),
    }


async def receipt_view(store, manifest, receipt):
    item = steer_item(receipt)
    location = await asyncio.to_thread(TimelineIndex(store, manifest).location_for, item["id"])
    return {**item, **(location or {})}


async def persist_receipt(store, manifest, receipt, **changes):
    updated = {**receipt, **changes, "revision": receipt["revision"] + 1}
    events = [{
        "id": f"steer-{updated['id']}:{updated['revision']}", "type": "steer",
        "actor": "user" if updated["revision"] == 0 else "system",
        "content": updated["text"], "data": {"payload": updated},
    }]
    if updated["mode"] == "native" and updated["status"] == "received":
        events.append({
            "id": f"steer-user-{updated['id']}", "type": "user_message", "actor": "user",
            "content": updated["text"],
            "data": {"steer_id": updated["id"], "turn_id": updated.get("turnId"),
                     **({"attachments": updated["attachments"]}
                        if updated.get("attachments") else {})},
        })
    appended = await asyncio.to_thread(
        store.append_events, space=manifest["space"], project=manifest["project"],
        session_id=manifest["id"], events=events,
    )
    if not any(event["id"] == events[0]["id"] for event in appended):
        existing = await asyncio.to_thread(TimelineIndex(store, manifest).steer, updated["id"])
        check_identity(existing, updated["runId"], updated["text"], updated.get("attachments"))
        return existing
    return updated


async def recover_steers(store, manifest, *, is_active=None, receipts=None):
    if receipts is None:
        receipts = await asyncio.to_thread(TimelineIndex(store, manifest).steers, unresolved=True)
    for receipt in receipts:
        if is_active and is_active():
            return
        if receipt["status"] not in {"queued", "sending"}:
            await persist_receipt(store, manifest, receipt, retryable=False)
            continue
        sending = receipt["status"] == "sending"
        await persist_receipt(
            store, manifest, receipt, status="uncertain" if sending else "cancelled",
            retryable=False, error=tr(
                "steering.the_previous_run_ended_receipt_is_unconfirmed",
            ) if sending
            else tr("steering.the_previous_run_ended_this_instruction_was_not"),
        )


class SteeringRun:
    def __init__(self, store, manifest, run_id, mode, emit, deliver_native=None):
        self.store, self.manifest, self.run_id, self.mode = store, manifest, run_id, mode
        self.emit, self.deliver_native = emit, deliver_native
        self.ready = asyncio.Event()
        self.lock = asyncio.Lock()
        self.turn_id = None
        self.turn_ids = set()
        self.native_turn_id = None
        self.closed = False
        self.records = {}
        self.queue = []
        self.batch = []
        self.worker = None
        self.delivery = None
        # Messages the harness holds and has not said the model read yet, by receipt id.
        self.confirming = {}

    def bind_turn(self, turn_id):
        self.turn_id = turn_id
        self.turn_ids.add(turn_id)
        self.ready.set()

    def native_ready(self, turn_id):
        self.native_turn_id = turn_id
        self._start_worker()

    async def _save(self, receipt, **changes):
        # The caller holds lock; persistence precedes delivery and visible acknowledgement.
        writing = asyncio.create_task(
            persist_receipt(self.store, self.manifest, receipt, **changes),
        )
        try:
            updated = await asyncio.shield(writing)
        except asyncio.CancelledError:
            updated = await writing
            self.records[updated["id"]] = updated
            raise
        self.records[updated["id"]] = updated
        view = await receipt_view(self.store, self.manifest, updated)
        try:
            await self.emit({"type": "upsert-item", "item": view})
        except (ConnectionError, OSError):
            logging.getLogger(__name__).warning("Steering receipt saved after UI disconnected")
        return updated

    async def submit(self, request_id, text, *, retry=False, attachments=None):
        await self.ready.wait()
        async with self.lock:
            receipt = self.records.get(request_id) or await asyncio.to_thread(
                TimelineIndex(self.store, self.manifest).steer, request_id,
            )
            if receipt:
                check_identity(receipt, self.run_id, text, attachments)
                if (receipt["status"] == "queued" and request_id not in self.queue
                        and receipt.get("turnId") in self.turn_ids and not self.closed):
                    # A log append can succeed before the manifest/API response fails.
                    self.records[request_id] = receipt
                    self.queue.append(request_id)
                    self._start_worker()
                can_retry = (retry and receipt["status"] == "failed" and receipt["retryable"]
                             and not self.closed
                             and receipt.get("nativeTurnId") == self.native_turn_id)
                if not can_retry:
                    return await receipt_view(self.store, self.manifest, receipt)
            else:
                receipt = new_receipt(
                    self.manifest, request_id, self.run_id, text, self.mode, self.turn_id,
                    attachments=attachments,
                )
            if self.closed:
                receipt = await self._save(
                    receipt, status="failed", retryable=False, error=tr(
                        "steering.this_turn_ended_the_instruction_was_not_delivere",
                    ),
                )
            else:
                receipt = await self._save(receipt, status="queued", retryable=False, error=None)
                self.queue.append(request_id)
                self._start_worker()
            return await receipt_view(self.store, self.manifest, receipt)

    def _start_worker(self):
        if (self.mode == "native" and self.native_turn_id and not self.closed and self.queue
                and (self.worker is None or self.worker.done())):
            self.worker = asyncio.create_task(self._deliver())

    async def _deliver(self):
        while True:
            async with self.lock:
                if self.closed or not self.queue:
                    return
                identifier = self.queue.pop(0)
                receipt = await self._save(
                    self.records[identifier], status="sending", nativeTurnId=self.native_turn_id,
                )
                if receipt["status"] != "sending":
                    continue
                if self.closed:
                    await self._save(receipt, status="cancelled", error=tr(
                        "steering.the_run_stopped_the_instruction_was_not_delivere",
                    ))
                    return
            try:
                images = receipt.get("attachments")
                if images:
                    await asyncio.to_thread(_check_images, images)
                    if self.closed:
                        raise SteerRejected(tr(
                            "steering.the_run_stopped_the_instruction_was_not_delivere",
                        ))
                self.delivery = asyncio.create_task(self.deliver_native(
                    receipt["text"], receipt["nativeTurnId"],
                    **({"attachments": images} if images else {}),
                ))
                read = await self.delivery
            except SteerRejected as error:
                changes = {"status": "failed", "error": str(error), "retryable": error.retryable}
            except asyncio.CancelledError:
                async with self.lock:
                    await self._save(receipt, status="uncertain", retryable=False,
                                     error=tr(
                                         "steering.the_run_stopped_receipt_of_this_instruction_is_u",
                                     ))
                    self.closed = True
                return
            except Exception:
                changes = {"status": "uncertain", "retryable": False,
                           "error": tr("steering.the_connection_was_interrupted_receipt_is_unconf")}
            else:
                if isinstance(read, SteerViaPaths):
                    async with self.lock:
                        receipt = await self._save(receipt, imagesAsPaths=True)
                    read = read.read
                if asyncio.isfuture(read):
                    if self.closed and not read.done():
                        read.cancel()
                    # The harness holds the message and says later when the model has read
                    # it (Claude reads at its next tool result). The next message is handed
                    # over meanwhile, so the model reads them together.
                    self.confirming[receipt["id"]] = asyncio.create_task(
                        self._confirm(receipt, read),
                    )
                    continue
                changes = {"status": "received", "retryable": False, "error": None}
            finally:
                self.delivery = None
            async with self.lock:
                await self._save(receipt, **changes)

    async def _confirm(self, receipt, read):
        """Purpose: Settle a handed-over message when the harness reports what became of it.

        Input: The delivering receipt and the harness's future for it. Output: None; the
        receipt becomes received when the model read the message, and unconfirmed when the
        turn ended, stopped or broke first. Such a message is never handed over again.
        """
        try:
            await read
        except SteerRejected as error:
            changes = {"status": "failed", "error": str(error), "retryable": error.retryable}
        except asyncio.CancelledError:
            async with self.lock:
                await self._save(self.records[receipt["id"]], status="uncertain",
                                 retryable=False, error=tr(
                                     "steering.the_run_stopped_receipt_of_this_instruction_is_u",
                                 ))
            return
        except Exception:
            changes = {"status": "uncertain", "retryable": False,
                       "error": tr("steering.the_connection_was_interrupted_receipt_is_unconf")}
        else:
            changes = {"status": "received", "retryable": False, "error": None}
        async with self.lock:
            await self._save(self.records[receipt["id"]], **changes)

    async def next_boundary(self):
        async with self.lock:
            if self.batch:
                raise RuntimeError("A steering batch is still awaiting acknowledgement")
            if self.closed or not self.queue:
                self.closed = True
                self.ready.set()
                return None
            pending, self.queue = self.queue, []
            parts = []
            for identifier in pending:
                receipt = self.records[identifier]
                images = receipt.get("attachments", [])
                if images:
                    try:
                        await asyncio.to_thread(_check_images, images)
                    except SteerRejected as error:
                        await self._save(receipt, status="failed", error=str(error))
                        continue
                if self.closed:
                    return None
                # Keep the paths next to their own text when several steers share a turn.
                parts.append(with_local_files(receipt["text"], images))
                self.batch.append(identifier)
                await self._save(receipt, status="sending")
            if not self.batch:
                self.closed = True
                self.ready.set()
                return None
            return "\n\n".join(parts), list(self.batch)

    @property
    def batch_text(self):
        return "\n\n".join(self.records[key]["text"] for key in self.batch)

    @property
    def batch_attachments(self):
        return [image for key in self.batch for image in self.records[key].get("attachments", [])]

    async def boundary_received(self):
        if not self.batch:
            return
        async with self.lock:
            for identifier in self.batch:
                receipt = self.records[identifier]
                if receipt["status"] == "sending":
                    await self._save(receipt, status="received", turnId=self.turn_id, error=None)
            self.batch.clear()

    def stop_accepting(self):
        self.closed = True
        self.ready.set()
        if self.delivery and not self.delivery.done() and not self.delivery.cancelling():
            self.delivery.cancel()
        for confirming in self.confirming.values():
            if not confirming.done() and not confirming.cancelling():
                confirming.cancel()

    async def close(self, reason="这一轮已结束，指令未投递。"):
        self.stop_accepting()
        async with self.lock:
            pass  # Wait for any already-claimed receipt write to finish.
        if self.worker:
            await asyncio.gather(self.worker, return_exceptions=True)
        await asyncio.gather(*self.confirming.values(), return_exceptions=True)
        async with self.lock:
            for receipt in list(self.records.values()):
                if receipt["status"] == "queued":
                    await self._save(receipt, status="cancelled", retryable=False, error=reason)
                elif receipt["status"] == "sending":
                    await self._save(receipt, status="uncertain", retryable=False,
                                     error=tr(
                                         "steering.the_run_ended_receipt_of_this_instruction_is_unc",
                                     ))
                elif receipt.get("retryable"):
                    await self._save(receipt, retryable=False)
            self.queue.clear()
