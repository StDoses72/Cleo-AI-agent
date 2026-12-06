"""Synthetic regression fixtures only: what the handoff brief keeps, shortens and leaves out."""

import json
import unittest

import test_harness_switch as fixtures

setUpModule = fixtures.setUpModule
tearDownModule = fixtures.tearDownModule


class HandoffBriefTests(unittest.IsolatedAsyncioTestCase):
    asyncSetUp = fixtures.HarnessSwitchTests.asyncSetUp

    def add(self, kind, content=None, **data):
        return self.store.append_event(
            space="productivity", project="project", session_id=self.id, event_type=kind,
            actor="user" if kind == "user_message" else "a", content=content,
            **({"data": data} if data else {}),
        )

    def turn(self, request, reply):
        asked = self.add("user_message", request)
        answered = self.add("assistant_message", reply)
        self.add("session_completed")
        return asked, answered

    def command(self, key, command, output, exit_code=0):
        """One Codex command: its start, a streamed chunk and the result with the whole output."""
        item = {"id": key, "type": "commandExecution", "command": command}
        self.add("tool_call", provider_event_type="item/started", payload={"item": item})
        self.add("terminal_output", output[:40],
                 provider_event_type="item/commandExecution/outputDelta",
                 payload={"itemId": key, "delta": output[:40]})
        return self.add("tool_result", provider_event_type="item/completed", payload={"item": {
            **item, "aggregatedOutput": output, "exitCode": exit_code,
            "status": "completed" if exit_code == 0 else "failed",
        }})

    def brief(self, **options):
        from cleo.harnesses.context import ConversationContext

        prepared = ConversationContext(self.store).prepare(
            self.id, self.store.read_events(self.id), **options)
        return prepared, json.loads(prepared.text[prepared.text.index("{"):])

    async def test_a_short_history_is_given_whole(self):
        self.turn("Rename the flag", "Renamed it in two files.")
        prepared, contents = self.brief()
        self.assertFalse(prepared.requires_reader)
        self.assertEqual(
            [record["text"] for record in contents["conversation"]],
            ["Rename the flag", "Renamed it in two files."],
        )
        self.assertEqual(contents["state"]["last_turn"], "turn 1 completed")

    async def test_the_last_eight_turns_stay_whole_and_older_requests_are_listed(self):
        turns = [self.turn(f"request {n} " + "q" * 60, f"reply {n} " + "r" * 2_000)
                 for n in range(1, 41)]
        prepared, contents = self.brief()
        self.assertTrue(prepared.requires_reader)
        self.assertLessEqual(len(prepared.text.encode()), 48_000)
        shown = {item["turn"]: item for item in contents["turns"]}
        for number in range(33, 41):
            self.assertEqual(shown[number]["user"], f"request {number} " + "q" * 60)
            self.assertEqual(shown[number]["reply"], f"reply {number} " + "r" * 2_000)
            self.assertNotIn("clipped", shown[number])
        # The budget is spent on whole turns beyond the eight, newest first.
        self.assertGreater(len(shown), 8)
        self.assertEqual(sorted(shown), list(range(41 - len(shown), 41)))
        listed = contents["earlier"]
        self.assertEqual([entry["turn"] for entry in listed], list(range(1, 41 - len(shown))))
        self.assertEqual(listed[0]["ref"], turns[0][0]["id"])
        self.assertEqual(listed[0]["reply_ref"], turns[0][1]["id"])
        self.assertTrue(listed[0]["user"].startswith("request 1 "))
        self.assertEqual(contents["coverage"]["turns_not_listed"], 0)

    async def test_requests_too_many_to_list_are_counted(self):
        for n in range(1, 301):
            self.turn(f"request {n} " + "q" * 300, f"reply {n} " + "r" * 2_000)
        prepared, contents = self.brief()
        self.assertLessEqual(len(prepared.text.encode()), 48_000)
        coverage = contents["coverage"]
        listed = [entry["turn"] for entry in contents["earlier"]]
        first = contents["turns"][0]["turn"]
        self.assertEqual(listed, list(range(first - len(listed), first)))
        self.assertGreater(coverage["turns_not_listed"], 0)
        self.assertEqual(
            coverage["turns_in_full"] + coverage["turns_listed"] + coverage["turns_not_listed"],
            300,
        )

    async def test_the_kept_turns_are_complete_even_past_the_budget(self):
        self.turn("request 0", "reply 0")
        for n in range(1, 8):
            self.turn(f"request {n}", f"reply {n} " + "长" * 3_000)
        self.add("user_message", "request 8")
        for n in range(150):
            self.command(f"exec-{n}", f"pytest tests/test_{n}.py", "ok")
        self.add("assistant_message", "reply 8 " + "长" * 3_000)
        self.add("session_completed")
        prepared, contents = self.brief()
        self.assertGreater(len(prepared.text.encode()), 48_000)
        self.assertLessEqual(len(prepared.text.encode()), 96_000)
        self.assertEqual([item["turn"] for item in contents["turns"]], list(range(2, 10)))
        for item in contents["turns"]:
            self.assertNotIn("clipped", item)
        self.assertEqual(contents["turns"][0]["reply"], "reply 1 " + "长" * 3_000)
        steps = contents["turns"][-1]["steps"]
        self.assertEqual(len(steps), 150)
        self.assertIn("command: pytest tests/test_0.py -> ok", steps[0])
        self.assertEqual([entry["turn"] for entry in contents["earlier"]], [1])

    async def test_eight_turns_past_the_ceiling_are_shortened_before_any_is_dropped(self):
        turns = [self.turn(f"request {n}", f"reply {n} " + "长" * 5_000) for n in range(1, 9)]
        prepared, contents = self.brief()
        self.assertLessEqual(len(prepared.text.encode()), 96_000)
        self.assertEqual([item["turn"] for item in contents["turns"]], list(range(1, 9)))
        last = contents["turns"][-1]
        self.assertLess(len(last["reply"].encode()), 15_000)
        self.assertTrue(last["reply"].startswith("reply 8 长"))
        self.assertEqual(last["clipped"], [f"reply {turns[-1][1]['id']}"])
        from cleo.harnesses.context import ContextReader

        reader = ContextReader(self.store, prepared.binding)
        self.assertIn("reply 8 长", reader.read_context(last["reply_ref"])["content"])

    async def test_tool_output_is_left_out_unless_the_call_failed(self):
        from cleo.harnesses.context import ContextReader, project

        self.turn("Old request", "Old reply " + "r" * 30_000)
        self.add("user_message", "Run the checks")
        self.add("provider_event", provider_event_type="turn/moderationMetadata",
                 payload={"metadata": {"scores": [0.1] * 50}})
        self.command("exec-1", "pytest -q", "." * 30_000 + "\n300 passed")
        self.add("thought", "half", provider_event_type="item/agentMessage/delta",
                 payload={"delta": "half"})
        self.add("thought", "The suite passes; now the linter.",
                 provider_event_type="item/completed",
                 payload={"item": {"type": "agentMessage", "phase": "commentary"}})
        failed = self.command("exec-2", "ruff check .", "E501 line too long\nFound 1 error", 1)
        self.add("session_cancelled")
        prepared, contents = self.brief()
        last = contents["turns"][-1]
        self.assertEqual(last["user"], "Run the checks")
        self.assertEqual(last["ended"], "cancelled")
        self.assertEqual(len(last["steps"]), 3)
        self.assertIn("command: pytest -q -> ok", last["steps"][0])
        self.assertEqual(last["steps"][1], "note: The suite passes; now the linter.")
        self.assertIn(f"command: ruff check . -> exit 1 (ref {failed['id']})", last["steps"][2])
        self.assertIn("Found 1 error", last["steps"][2])
        self.assertNotIn("300 passed", prepared.text)
        self.assertNotIn("moderationMetadata", prepared.text)
        self.assertEqual(contents["state"]["last_turn"],
                         "turn 2 cancelled, without a final reply")
        kinds = [record["type"] for record in project(self.store.read_events(self.id))]
        self.assertNotIn("terminal_output", kinds)
        self.assertNotIn("provider_event", kinds)
        self.assertEqual(kinds.count("note"), 1)
        # The full output of the passing command is one lookup away.
        reader = ContextReader(self.store, prepared.binding)
        self.assertTrue(reader.search_context("300 passed")["results"])

    async def test_streamed_output_stays_when_no_result_reports_it(self):
        from cleo.harnesses.context import project

        self.add("user_message", "Start the server")
        item = {"id": "exec-9", "type": "commandExecution", "command": "npm run dev"}
        self.add("tool_call", provider_event_type="item/started", payload={"item": item})
        self.add("terminal_output", "listening on 5173",
                 provider_event_type="item/commandExecution/outputDelta",
                 payload={"itemId": "exec-9", "delta": "listening on 5173"})
        records = project(self.store.read_events(self.id))
        self.assertIn("listening on 5173", [r["text"].splitlines()[0] for r in records])

    async def test_state_names_changed_files_and_what_was_created(self):
        cwd = str(self.store.load_manifest(self.id).get("cwd") or ".")
        self.turn("Old request", "Old reply " + "r" * 50_000)
        self.add("user_message", "Fix the parser and open a pull request")

        def tool(key, name, arguments, output, error=False):
            self.add("tool_call", provider_event_type="tool_call",
                     payload={"id": key, "name": name, "input": arguments})
            return self.add("tool_result", provider_event_type="tool_result", payload={
                "tool_use_id": key, "content": [{"type": "text", "text": output}],
                "is_error": error, "status": "failed" if error else "completed"})

        tool("t1", "Read", {"file_path": f"{cwd}/src/parser.py"}, "source " * 2_000)
        tool("t2", "Edit", {"file_path": f"{cwd}/src/parser.py", "old_string": "a",
                            "new_string": "b"}, "updated")
        tool("t3", "Write", {"file_path": f"{cwd}/src/broken.py", "content": "x"},
             "permission denied", error=True)
        tool("t4", "Bash", {"command": "git commit -am 'Fix parser' && gh pr create --fill"},
             "https://github.com/acme/widgets/pull/42\n")
        elsewhere = tool("t5", "Write", {"file_path": "/elsewhere/notes/plan.md",
                                         "content": "x"}, "created")
        self.add("assistant_message", "Opened the pull request.")
        self.add("session_completed")
        self.turn("Thanks", "You're welcome.")
        _, contents = self.brief()
        state = contents["state"]
        self.assertEqual(state["changed_files"], ["src/parser.py"])
        self.assertEqual(state["outside_cwd"],
                         [{"path": "/elsewhere/notes/plan.md", "ref": elsewhere["id"]}])
        self.assertEqual(state["created"], ["https://github.com/acme/widgets/pull/42"])
        self.assertEqual(state["last_turn"], "turn 3 completed")
        earlier = next(item for item in contents["turns"] if item["turn"] == 2)
        self.assertEqual(earlier["tools"], "2 Write, 1 Read, 1 Edit, 1 Bash")
        self.assertEqual(earlier["changed"], ["src/parser.py"])
        self.assertEqual(
            earlier["actions"], ["Bash: git commit -am 'Fix parser' && gh pr create --fill -> ok"])
        self.assertEqual(len(earlier["failed"]), 1)
        self.assertIn("Write: ", earlier["failed"][0])
        self.assertIn("-> failed (ref ", earlier["failed"][0])
        self.assertNotIn("source source", json.dumps(contents))

    async def test_a_command_run_in_another_folder_is_named_and_git_is_left_to_the_receiver(self):
        cwd = str(self.store.load_manifest(self.id).get("cwd") or ".")
        self.add("user_message", "Cut the release")
        for key, folder in (("exec-1", cwd), ("exec-2", "/elsewhere/release-worktree")):
            item = {"id": key, "type": "commandExecution", "cwd": folder,
                    "command": "git worktree add ../release -b release/v1"}
            self.add("tool_call", provider_event_type="item/started", payload={"item": item})
            result = self.add("tool_result", provider_event_type="item/completed", payload={
                "item": {**item, "aggregatedOutput": "", "exitCode": 0, "status": "completed"}})
        self.add("assistant_message", "Release branch is ready.")
        self.add("session_completed")
        prepared, contents = self.brief()
        self.assertEqual(contents["state"]["outside_cwd"],
                         [{"path": "/elsewhere/release-worktree/", "ref": result["id"]}])
        self.assertNotIn("changed_files", contents["state"])
        self.assertIn("run git status, git log and git worktree list", prepared.text)

    async def test_a_request_may_be_as_long_as_before_the_brief_grew(self):
        async def create_context(cwd, model, binding):
            return await self.b.create_session(cwd, model)

        self.b.create_context_session = create_context
        for n in range(40):
            await self.adapter.prompt(self.id, f"request {n} " + "q" * 2_000)
        await self.adapter.switch_session(self.id, "b")
        await self.adapter.prompt(self.id, "新" * 13_000)
        self.assertEqual(len(self.b.calls), 1)
        self.assertGreater(len(self.b.calls[0][1].encode()), 64_000)

    async def test_the_brief_never_exceeds_a_small_budget(self):
        for n in range(1, 13):
            self.turn(f"request {n} " + "q" * 900, f"reply {n} " + "r" * 900)
        prepared, contents = self.brief(inline_bytes=4096, ceiling_bytes=4096)
        self.assertLessEqual(len(prepared.text.encode()), 4096)
        self.assertEqual(contents["turns"][-1]["turn"], 12)
        self.assertEqual(contents["coverage"]["turns"], 12)


if __name__ == "__main__":
    unittest.main()
