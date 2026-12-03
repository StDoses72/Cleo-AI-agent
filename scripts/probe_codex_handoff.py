"""Probe Codex's single-writer lock with the real CLI, without model calls (#210).

Uses a fresh CODEX_HOME and CLEO_HOME under a temporary directory and prints one line per step:

  shared.*   two protocol clients on one app-server (Unix socket, WebSocket) resume the same thread
  second.*   an independent app-server on the same CODEX_HOME may read it but not resume it, also
             after both clients unsubscribe (the app-server keeps an idle thread loaded a while)
  cleo.*     Cleo's CodexProvider: a held session is reported as busy before anything is sent,
             history is read without resuming, the session resumes once the holder exits, and
             another client resumes it once Cleo closes its session

Usage (from the repository root, with the CLI Cleo bundles):
  CLEO_CODEX_BIN=<path to codex> python scripts/probe_codex_handoff.py
Requires the ``websockets`` package (in the development environment).
"""
from __future__ import annotations

import asyncio
import json
import os
import subprocess
import sys
import tempfile
import time

ROOT = tempfile.mkdtemp(prefix="cleo-codex-handoff-")
os.environ["CODEX_HOME"] = HOME = os.path.join(ROOT, "codex")
os.environ["CLEO_HOME"] = os.path.join(ROOT, "cleo")
# Run from inside Cleo, the desktop's absolute configuration paths would be inherited (#231).
os.environ["CLEO_CONFIG_PATH"] = os.path.join(ROOT, "cleo", "config", "cleo.json")
os.environ["CLEO_HARNESSES_CONFIG_PATH"] = os.path.join(ROOT, "cleo", "config", "harnesses.json")
os.makedirs(HOME)
sys.path.insert(0, os.getcwd())
BIN = os.environ["CLEO_CODEX_BIN"]


class Client:
    """A minimal app-server protocol client over the WebSocket of a Unix socket."""

    def __init__(self, ws):
        self.ws, self.count = ws, 0

    async def call(self, method, params):
        self.count += 1
        request = self.count
        await self.ws.send(json.dumps({"id": request, "method": method, "params": params}))
        while True:
            message = json.loads(await self.ws.recv())
            if message.get("id") == request and "method" not in message:
                return message


def outcome(reply):
    return "ok" if "result" in reply else reply.get("error")


def serve(sock):
    process = subprocess.Popen([BIN, "app-server", "--listen", f"unix://{sock}"],
                               stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    for _ in range(200):
        if os.path.exists(sock):
            break
        time.sleep(0.05)
    return process


async def connect(sock, name):
    import websockets

    client = Client(await websockets.unix_connect(sock, "ws://localhost/", max_size=None))
    await client.call("initialize", {"clientInfo": {"name": name, "title": name, "version": "0"},
                                     "capabilities": {"experimentalApi": True}})
    await client.ws.send(json.dumps({"method": "initialized"}))
    return client


async def held_thread(client, work):
    """Start a thread and save one item to its rollout, so another process could resume it."""
    thread = (await client.call("thread/start", {"cwd": work}))["result"]["thread"]["id"]
    await client.call("thread/inject_items", {"threadId": thread, "items": [{
        "type": "message", "role": "user", "content": [{"type": "input_text", "text": "probe"}]}]})
    return thread


async def shared_and_second(work):
    first = serve(os.path.join(ROOT, "one.sock"))
    second = None
    try:
        a = await connect(os.path.join(ROOT, "one.sock"), "client-a")
        b = await connect(os.path.join(ROOT, "one.sock"), "client-b")
        thread = await held_thread(a, work)
        resume = {"threadId": thread, "cwd": work}
        print("shared.resume_b:", outcome(await b.call("thread/resume", resume)))
        print("shared.resume_a:", outcome(await a.call("thread/resume", resume)))
        loaded = (await a.call("thread/loaded/list", {}))["result"]["data"]
        print("shared.loaded_threads:", len(loaded))
        second = serve(os.path.join(ROOT, "two.sock"))
        c = await connect(os.path.join(ROOT, "two.sock"), "client-c")
        print("second.read:", outcome(await c.call("thread/read", {"threadId": thread})))
        print("second.resume:", outcome(await c.call("thread/resume", resume)))
        for client in (a, b):
            await client.call("thread/unsubscribe", {"threadId": thread})
        await asyncio.sleep(0.5)
        print("second.resume_after_unsubscribe:", outcome(await c.call("thread/resume", resume)))
    finally:
        for process in (first, second):
            if process is not None:
                process.terminate()
                process.wait(5)


async def cleo(work):
    from cleo.harnesses.provider import NativeSessionBusyError
    from cleo.integrations.harnesses.codex import CodexProvider

    sock = os.path.join(ROOT, "other.sock")
    other = serve(sock)
    holder = await connect(sock, "other-client")
    thread = await held_thread(holder, work)
    provider = CodexProvider(None)
    try:
        await provider.resume_session(thread, work)
        print("cleo.resume_while_held: resumed (unexpected)")
    except NativeSessionBusyError:
        print("cleo.resume_while_held: NativeSessionBusyError")
    await provider.read_native_turns(thread)
    print("cleo.read_while_held: ok")
    other.terminate()
    other.wait(5)
    started = time.perf_counter()
    session = await provider.resume_session(thread, work)
    print(f"cleo.resume_after_holder_exits: same_id={session.native_id == thread} "
          f"{(time.perf_counter() - started) * 1000:.0f} ms")
    await provider.close(session.id)
    started = time.perf_counter()
    other = serve(sock + "2")
    try:
        again = await connect(sock + "2", "other-again")
        reply = await again.call("thread/resume", {"threadId": thread, "cwd": work})
        print(f"cleo.other_resumes_after_cleo_closes: {outcome(reply)} "
              f"{(time.perf_counter() - started) * 1000:.0f} ms (with app-server start)")
    finally:
        other.terminate()
        other.wait(5)


async def main():
    work = tempfile.mkdtemp(prefix="work-", dir=ROOT)
    await shared_and_second(work)
    await cleo(work)


if __name__ == "__main__":
    asyncio.run(main())
