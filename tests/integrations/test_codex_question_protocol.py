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
            item = ({
                "type": "function_call", "name": "request_user_input",
                "id": "fc_choose", "call_id": "choose",
                "arguments": json.dumps({"questions": questions}),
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

        async def emit(event):
            if event.type == "question_request":
                observed.append(event.data)
                await provider.resolve_question(
                    session.id, event.data["id"], {"style": ["Simple"], "name": ["Lake"]},
                )

        try:
            result = await provider.prompt(session.id, "Ask for two details.", emit)
            assert result.status == "completed", result.error
        finally:
            await provider.close(session.id)

    try:
        asyncio.run(asyncio.wait_for(scenario(), 30))
        assert "request_user_input" in [tool.get("name") for tool in requests[0]["tools"]]
        request, = observed
        assert [q["id"] for q in request["questions"]] == ["style", "name"]
        output, = [item["output"] for item in requests[-1]["input"]
                   if item["type"] == "function_call_output" and item["call_id"] == "choose"]
        assert json.loads(output)["answers"] == {
            "style": {"answers": ["Simple"]}, "name": {"answers": ["Lake"]},
        }
    finally:
        server.shutdown()
        server.server_close()
        thread.join(timeout=2)
