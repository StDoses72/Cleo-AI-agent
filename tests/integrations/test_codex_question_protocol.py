"""Exercise the real Codex app-server with a scripted local model, without an account."""

import asyncio
import gzip
import json
import os
import threading
from dataclasses import replace
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import pytest

from cleo.integrations.harnesses.codex import CodexProvider
from cleo.integrations.harnesses.memory import MemoryMcp


@pytest.mark.skipif(not os.environ.get("CLEO_TEST_CODEX_BIN"), reason="Requires opt-in Codex CLI")
@pytest.mark.parametrize("approval", ["user", "deny_all"])
def test_default_mode_questions_reach_cleo_and_return_to_codex(tmp_path, monkeypatch, approval):
    requests = []
    offered = {}
    async_questions = [
        {"title": "Which style?", "options": ["Simple", "Detailed"]},
        {"title": "What name?"},
    ]
    questions = [
        {"id": "style", "header": "Style", "question": "Which style?", "options": [
            {"label": "Simple", "description": "One page"},
            {"label": "Detailed", "description": "Several pages"},
        ]},
        {"id": "name", "header": "Name", "question": "What name?", "options": [
            {"label": "Garden", "description": "Green"},
            {"label": "Town", "description": "Urban"},
        ]},
    ]

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *_args):
            pass

        def do_POST(self):
            body = self.rfile.read(int(self.headers["Content-Length"]))
            if self.headers.get("Content-Encoding") == "gzip":
                body = gzip.decompress(body)
            requests.append(json.loads(body))
            if len(requests) == 1:
                tools = list(requests[0].get("tools", []))
                for field in requests[0]["input"]:
                    if field["type"] == "additional_tools":
                        tools.extend(field["tools"])
                for tool in tools:
                    for nested in tool.get("tools", [tool]):
                        offered[nested.get("name")] = tool["name"] if "tools" in tool else None
            name = ("request_user_input_async" if "request_user_input_async" in offered
                    else "request_user_input")
            item = ({
                "type": "function_call", "name": name,
                **({"namespace": offered[name]} if offered.get(name) else {}),
                "id": "fc_choose", "call_id": "choose",
                "arguments": json.dumps({
                    "questions": async_questions if name.endswith("_async") else questions,
                }),
            } if len(requests) == 1 else {
                "type": "message", "id": "msg_done", "role": "assistant",
                "content": [{"type": "output_text", "text": "Done."}],
            })
            events = [
                {"type": "response.output_item.done", "output_index": 0, "item": item},
                {"type": "response.completed", "response": {
                    "id": f"resp_{len(requests)}", "status": "completed", "output": [item],
                    "usage": {"input_tokens": 1, "output_tokens": 1, "total_tokens": 2},
                }},
            ]
            data = "".join(f"data: {json.dumps(event)}\n\n" for event in events).encode()
            self.send_response(200)
            self.send_header("Content-Type", "text/event-stream")
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)

    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    provider = CodexProvider(None, approval_mode=approval, memory_mcp=MemoryMcp(tmp_path / "mem"))

    def local_client(config, **kwargs):
        return CodexProvider._client(replace(
            config, cwd=str(tmp_path), codex_bin=os.environ["CLEO_TEST_CODEX_BIN"],
            config_overrides=(
                *config.config_overrides, "mcp_servers.cleo.enabled=false",
                'model_provider="local_probe"', 'model_providers.local_probe.name="Local"',
                f'model_providers.local_probe.base_url="http://127.0.0.1:{server.server_port}/v1"',
                'model_providers.local_probe.wire_api="responses"',
                "model_providers.local_probe.requires_openai_auth=false",
                "features.apps=false", "features.plugins=false", "features.shell_snapshot=false",
            ),
        ), **kwargs)

    monkeypatch.setattr(provider, "_client", local_client)
    observed = []

    async def scenario():
        session = await provider.create_session(str(tmp_path), model="gpt-6.3-astra")
        await provider.enable_questions(session.id)

        async def send_answer(request):
            if "request_user_input_async" in offered and approval == "user":
                # The same picker must work even after the model has stopped generating.
                while provider._sessions[session.id].active_turn is not None:
                    await asyncio.sleep(.01)
            first, second = request["questions"]
            await provider.resolve_question(
                session.id, request["id"], {first["id"]: ["Simple"], second["id"]: ["Lake"]},
            )

        responses = []

        async def emit(event):
            if event.type == "question_request":
                observed.append(event.data)
                responses.append(asyncio.create_task(send_answer(event.data)))

        try:
            result = await provider.prompt(session.id, "Ask for two details.", emit)
            await asyncio.gather(*responses)
            assert result.status == "completed", result.error
            assert result.response == "Done."
            if "request_user_input_async" in offered and approval == "user":
                assert len(result.continuation_turn_ids) == 1
        finally:
            await provider.close(session.id)

    try:
        asyncio.run(asyncio.wait_for(scenario(), 30))
        request, = observed
        assert [q["question"] for q in request["questions"]] == ["Which style?", "What name?"]
        if "request_user_input_async" in offered:
            assert request["questions"][1]["options"] == []
            answers = [item for item in requests[-1]["input"]
                       if item.get("role") == "user" and "Lake" in str(item)]
            assert len(answers) == 1 and "Simple" in str(answers)
            return
        assert "request_user_input" in offered
        output, = [item["output"] for item in requests[-1]["input"]
                   if item["type"] == "function_call_output" and item["call_id"] == "choose"]
        assert json.loads(output)["answers"] == {
            "style": {"answers": ["Simple"]}, "name": {"answers": ["Lake"]},
        }
    finally:
        server.shutdown()
        server.server_close()
        thread.join(timeout=2)


@pytest.mark.parametrize("when", ["live", "late", "cancel"])
def test_async_question_has_one_picker_and_no_duplicate_answer(when):
    from types import SimpleNamespace
    from unittest.mock import AsyncMock

    from cleo.integrations.harnesses.codex import _CodexRuntime

    async def scenario():
        item = {"id": "choose", "type": "agentMessage", "delivery": "async",
                "phase": "final_answer", "text": "Which style?",
                "questions": [{"title": "Which style?", "options": ["Simple", "Detailed"]}]}
        asked = asyncio.Event()
        delivered = asyncio.Event()
        finished = asyncio.Event()

        def notification(method, **params):
            return SimpleNamespace(method=method, payload=SimpleNamespace(params=params))

        async def steer(text):
            assert "Simple" in text and "choose" in text
            delivered.set()
            return SimpleNamespace(turn_id="first")

        async def stream():
            yield notification("item/started", item=item)
            yield notification("item/completed", item=item)
            if when == "live":
                await delivered.wait()
            yield notification("turn/completed", turn={"status": "completed"})
            finished.set()

        async def followup():
            yield notification("turn/completed", turn={"status": "completed"})

        start = AsyncMock(side_effect=[
            SimpleNamespace(id="first", stream=stream, steer=steer),
            SimpleNamespace(id="second", stream=followup),
        ])
        provider = CodexProvider(None)
        provider._sessions["s"] = _CodexRuntime(
            SimpleNamespace(), SimpleNamespace(id="s", turn=start),
        )
        await provider.enable_questions("s")
        events = []

        async def receive(event):
            events.append(event)
            if event.type == "question_request":
                asked.set()

        task = asyncio.create_task(provider.prompt("s", "ask", receive))
        await asked.wait()
        if when != "live":
            await finished.wait()
        request, = provider.pending_questions("s")
        if when == "cancel":
            task.cancel()
            with pytest.raises(asyncio.CancelledError):
                await task
        else:
            await provider.resolve_question("s", request["id"], {"0": ["Simple"]})
            result = await task
            assert result.turn_id == "first"
            assert result.continuation_turn_ids == (("second",) if when == "late" else ())
        assert delivered.is_set() == (when == "live")
        assert start.await_count == (2 if when == "late" else 1)
        assert not provider.pending_questions("s")
        assert [e.type for e in events if e.type != "runtime_turn_started"] == [
            "question_request", "question_response",
        ]

    asyncio.run(asyncio.wait_for(scenario(), 3))
