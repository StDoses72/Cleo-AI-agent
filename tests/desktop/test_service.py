import asyncio
import base64
import subprocess
from pathlib import Path
from threading import Event, Timer
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest
from langchain_core.messages import AIMessage, HumanMessage

from cleo.desktop.agent_system import CallableRuntime, TurnInput
from cleo.desktop.presenters import usage_from_events, usage_view
from cleo.desktop.service import CHAT_COMMANDS, PRODUCTIVITY_COMMANDS, DesktopService
from cleo.harnesses.control import HarnessModel, SessionOptions
from cleo.harnesses.models import AgentEvent
from cleo.memory.paths import memory_state_path
from cleo.memory.state import (
    get_session_source,
    mark_consolidation_skipped,
    touch_session_source,
)
from cleo.sessions.store import SessionStore


@pytest.mark.parametrize("space,mode", [
    ("non_productivity", "manual"), ("non_productivity", "auto"),
    ("productivity", "manual"), ("productivity", "auto"),
])
def test_task_boundaries_run_at_real_turn_entry_without_switching_main(
    tmp_path, monkeypatch, space, mode,
):
    """Purpose: Lock task accounting to both real desktop entry paths with no network."""
    from cleo.routing.evaluator import AssessmentReply
    from cleo.routing.models import RoutingSettings
    from cleo.runtime import task_tracking
    from cleo.runtime.task_usage import task_usage

    async def scenario():
        service = _service(tmp_path)
        service.settings.PROFILE_DIR = tmp_path / "config" / "profiles"
        service.store.create_session(session_id="task-root", space=space, project="general",
                                     provider="cleo", owner_type="user")
        options = {"model": "fixed-main", "routing_mode": mode}
        service.store.update_manifest("task-root", runtime_options=options)
        policy = RoutingSettings(enabled=True, task_tracking_enabled=True)
        monkeypatch.setattr("cleo.routing.models.load_policy", lambda _: policy)
        complete = AsyncMock(side_effect=[
            AssessmentReply('{"decision":"continue"}', {"total_tokens": 3,
                            "input_tokens": 2, "output_tokens": 1}),
            AssessmentReply('{"decision":"new"}', {"total_tokens": 3,
                            "input_tokens": 2, "output_tokens": 1}),
        ])
        monkeypatch.setattr(task_tracking, "complete_assessment", complete)
        observed = []

        async def run(turn, emit):
            manifest = service.store.load_manifest(turn.manifest["id"])
            observed.append(manifest["usage_task_id"])
            service.store.append_events(
                session_id=manifest["id"], space=space, project="general", events=[
                    {"type": "user_message", "actor": "user", "content": turn.prompt},
                    {"type": "usage", "actor": "fixture", "data": {
                        "call_id": f"call-{len(observed)}", "usage": {
                            "input_tokens": 10, "output_tokens": 2}}},
                ],
            )
            await emit({"type": "done", "summary": "fixture"})

        monkeypatch.setattr(service, "_agent_system", lambda _: SimpleNamespace(run_turn=run))
        monkeypatch.setattr(service, "_steer_mode", lambda _: "boundary")
        emitted = []
        for prompt in ("first goal", "correct it", "different goal"):
            await service.stream_turn(thread_id="task-root", prompt=prompt, attachments=[],
                                      emit=AsyncMock(side_effect=emitted.append))
        assert observed[0] == observed[1] and observed[2] != observed[1]
        assert service.store.load_manifest("task-root")["runtime_options"] == options
        assert complete.await_count == 2
        assert all(call.args[0].model == "chat-test" for call in complete.await_args_list)
        usage = task_usage(service.store, "task-root")
        assert usage["total"] == 15 and usage["history"][0]["total"] == 27
        assert any(event["type"] == "task-usage" for event in emitted)

    asyncio.run(scenario())


def test_chat_attachment_reads_document_from_local_path(tmp_path) -> None:
    document = tmp_path / "brief.pdf"
    document.write_bytes(b"%PDF-test")

    attachment = asyncio.run(
        DesktopService._chat_attachment(
            {
                "name": "brief.pdf",
                "path": str(document),
                "mimeType": "application/pdf",
            }
        )
    )

    assert attachment == {
        "name": "brief.pdf",
        "base64": base64.b64encode(b"%PDF-test").decode("ascii"),
        "mime_type": "application/pdf",
    }


class FakeRuntime:
    def __init__(self) -> None:
        self.current_thread_id = None
        self.current_space = "non_productivity"
        self.current_project = None
        self.projects = {
            "non_productivity": ["general"],
            "productivity": ["workspace"],
        }
        self.recent_threads = {
            "non_productivity": [],
            "productivity": [],
        }
        self.project_paths = {
            "non_productivity": {},
            "productivity": {},
        }
        self.removed_projects = {
            "non_productivity": [],
            "productivity": [],
        }

    def projects_for(self, space: str) -> list[str]:
        return list(self.projects[space])

    def update_current_space(self, value: str) -> None:
        self.current_space = value

    def update_current_project(self, value: str) -> None:
        self.current_project = value
        if value not in self.projects[self.current_space]:
            self.projects[self.current_space].append(value)

    def update_current_thread_id(self, value: str) -> None:
        self.current_thread_id = value

    def append_recent_threads(self, thread_id: str, space: str) -> None:
        self.recent_threads[space] = [
            candidate for candidate in self.recent_threads[space] if candidate != thread_id
        ] + [thread_id]

    def forget_thread(self, thread_id: str, space: str) -> None:
        self.recent_threads[space] = [
            candidate for candidate in self.recent_threads[space] if candidate != thread_id
        ]
        if self.current_thread_id == thread_id:
            self.current_thread_id = None

    def register_project(self, space: str, name: str, path: str) -> None:
        if name not in self.projects[space]:
            self.projects[space].append(name)
        self.project_paths[space][name] = path
        self.removed_projects[space] = [
            project for project in self.removed_projects[space] if project != name
        ]

    def remove_project(self, space: str, name: str) -> None:
        self.projects[space] = [project for project in self.projects[space] if project != name]
        self.project_paths[space].pop(name, None)
        if name not in self.removed_projects[space]:
            self.removed_projects[space].append(name)
        if self.current_space == space and self.current_project == name:
            self.current_project = None
            self.current_thread_id = None

    def project_path(self, space: str, name: str) -> str | None:
        return self.project_paths[space].get(name)

    def is_project_removed(self, space: str, name: str) -> bool:
        return name in self.removed_projects[space]


class FakeProductivity:
    default_provider = "codex"
    providers = {
        "codex": SimpleNamespace(
            enabled=True,
            type="codex_sdk",
            model="gpt-test",
            models=[],
            options=SimpleNamespace(sandbox="workspace-write", approval_mode="auto_review"),
        )
    }

    @classmethod
    def provider(cls, name: str):
        return cls.providers[name]


class FakeProviderMetadata:
    provider_type = "codex_sdk"

    def session_provider_type(self, _session_id):
        return self.provider_type

    def session_capabilities(self, _session_id):
        return DesktopService._capabilities(self.provider_type)


class FakeAdapter(FakeProviderMetadata):
    def __init__(self, store: SessionStore) -> None:
        self.store = store
        self.created_with = None
        self.closed = []
        self.updated_with = None
        self.resolved = []
        self.approvals_enabled = []

    @property
    def providers(self):
        return ("codex",)

    async def list_models(self, provider):
        assert provider == "codex"
        return (
            HarnessModel(
                id="gpt-test",
                display_name="GPT Test",
                description="Test model",
                is_default=True,
                default_effort="high",
                supported_efforts=("low", "high"),
            ),
        )

    async def create_session(self, provider, *, project_path, model, project, options=None):
        self.created_with = {
            "provider": provider,
            "project_path": project_path,
            "model": model,
            "project": project,
            **({"options": options} if options is not None else {}),
        }
        session_id = "productivity-test"
        self.store.create_session(
            session_id=session_id,
            space="productivity",
            project=project,
            provider=provider,
            owner_type="user",
            native_session_id="native-test",
            cwd=project_path,
        )
        return SimpleNamespace(id=session_id, project=project, project_path=project_path)

    async def update_session_options(self, session_id, **changes):
        self.updated_with = {"session_id": session_id, **changes}
        manifest = self.store.load_manifest(session_id)
        current = manifest.get("runtime_options") or {}
        self.store.update_manifest(session_id, runtime_options={**current, **changes})

    def session_options(self, _session_id):
        return SimpleNamespace(approval_mode="auto_review")

    def pending_questions(self, _session_id):
        return []

    async def close(self, session_id: str) -> None:
        self.closed.append(session_id)

    async def resolve_approval(self, session_id, approval_id, decision):
        self.resolved.append((session_id, approval_id, decision))
        return {"id": approval_id, "decision": decision}

    async def enable_user_approvals(self, session_id):
        self.approvals_enabled.append(session_id)

    async def aclose(self) -> None:
        pass


def _service(tmp_path: Path) -> DesktopService:
    memory_root = tmp_path / "memory"
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    from cleo.config.settings import AgentProfile

    primary_profile = AgentProfile(
        provider="openai",
        model="chat-test",
        max_tokens=64_000,
        api_key="test-key",
    )
    secondary_profile = AgentProfile(
        provider="openai",
        model="chat-secondary",
        max_tokens=32_000,
        api_key="test-key",
    )
    config_path = tmp_path / "cleo.json"
    config_path.write_text(
        '{"active_profiles":{"agent":"primary","dream_enabled":true}}', encoding="utf-8",
    )
    settings = SimpleNamespace(
        PROFILE_DIR=config_path,
        MEMORY_DIR=memory_root,
        SESSION_INDEX_PATH=memory_root / "sessions.sqlite3",
        active_directory_profile=SimpleNamespace(root_path=workspace),
        active_agent_profile=primary_profile,
        active_profiles=SimpleNamespace(agent="primary"),
        profiles=SimpleNamespace(
            agents={"primary": primary_profile, "secondary": secondary_profile}
        ),
        active_shell_profile=SimpleNamespace(sandbox_root=workspace),
        productivity=FakeProductivity(),
    )
    store = SessionStore(settings.MEMORY_DIR, settings.SESSION_INDEX_PATH)
    return DesktopService(
        settings_model=settings,
        store=store,
        runtime=FakeRuntime(),
        adapter=SimpleNamespace(aclose=_async_none),
    )


async def _async_none() -> None:
    pass


async def _replaced_live_provider(tmp_path, monkeypatch):
    from cleo.config.settings import (
        AcpHarnessOptions,
        AcpHarnessSettings,
        CodexHarnessSettings,
        ProductivitySettings,
    )
    from cleo.harnesses.provider import ProviderSession
    from cleo.harnesses.service import AgentService
    from cleo.integrations.harnesses.acp import AcpAgentSpec, AcpProvider
    from cleo.integrations.harnesses.codex import CodexProvider

    service = _service(tmp_path)
    settings = ProductivitySettings(default_provider="shared", providers={
        "shared": AcpHarnessSettings(
            model="old-model", options=AcpHarnessOptions(command="unused"),
        ),
    })
    service.settings.productivity = settings
    adapter = AgentService(tmp_path / "workspace", session_store=service.store)
    service._adapter_instance = adapter
    old = AcpProvider("shared", AcpAgentSpec(command="unused"))
    new = CodexProvider("new-model", name="shared")
    for provider, native, initial in (
        (old, "old-native", SessionOptions(model="old-model", approval_mode="user")),
        (new, "new-native", SessionOptions(model="new-model", approval_mode="deny_all",
                                         sandbox="workspace-write")),
    ):
        options = {"value": initial}

        async def update(_session_id, _options=options, **changes):
            _options["value"] = SessionOptions(**{
                **_options["value"].as_dict(),
                **{key: value for key, value in changes.items() if value is not None},
            })
            return _options["value"]

        monkeypatch.setattr(provider, "create_session", AsyncMock(
            return_value=ProviderSession(id=native, native_id=native),
        ))
        monkeypatch.setattr(provider, "session_options", lambda _, state=options: state["value"])
        monkeypatch.setattr(provider, "update_session_options", update)
        monkeypatch.setattr(provider, "enable_user_approvals", AsyncMock())
        monkeypatch.setattr(provider, "close", AsyncMock())
    monkeypatch.setattr(new, "enable_questions", AsyncMock())
    monkeypatch.setattr(new, "pending_questions", lambda _: [])
    monkeypatch.setattr(new, "permission_capabilities", lambda _: {})
    monkeypatch.setattr(new, "session_native_id", lambda session_id: session_id)
    adapter.register(old)
    old_thread = await service.create_thread(
        space="productivity", project_id_value="productivity:workspace", provider="shared",
    )
    settings.providers["shared"] = CodexHarnessSettings(model="new-model")
    adapter.register(new, replace=True)
    return service, old_thread["id"], old, new


def test_live_capabilities_and_permissions_survive_same_name_provider_replacement(
    tmp_path, monkeypatch,
):
    async def scenario():
        service, old_id, old, _new = await _replaced_live_provider(tmp_path, monkeypatch)
        manifest = service.store.load_manifest(old_id)
        profile = service._runtime_profile(manifest)
        assert not service._rewindable(manifest)
        assert profile["steerMode"] == "boundary"
        assert not profile["supportsQuestions"] and not profile["supportsFastMode"]
        assert profile["permissionOptions"]["access"] == []
        assert {item["value"] for item in profile["permissionOptions"]["approval"]} == {
            "user", "auto_allow", "deny_all",
        }
        assert (profile["model"], profile["access"], profile["approval"]) == (
            "old-model", "default", "user",
        )
        assert profile["models"] == ["old-model"]
        with pytest.raises(ValueError, match="不支持编辑"):
            await service.rewind_thread(thread_id=old_id, item_id="unused")
        changed = await service.update_runtime(thread_id=old_id, update={"approval": "auto_allow"})
        assert changed["approval"] == "auto_allow"
        await service._enable_desktop_approvals(old_id, "shared")
        assert old.enable_user_approvals.await_count == 2

        new_thread = await service.create_thread(
            space="productivity", project_id_value="productivity:workspace", provider="shared",
        )
        new_manifest = service.store.load_manifest(new_thread["id"])
        assert service._rewindable(new_manifest)
        assert new_thread["runtime"]["steerMode"] == "native"
        assert new_thread["runtime"]["supportsQuestions"]
        assert new_thread["runtime"]["supportsFastMode"]
        assert new_thread["runtime"]["permissionOptions"]["access"]
        assert new_thread["runtime"]["approval"] == "deny_all"
        changed = await service.update_runtime(
            thread_id=new_thread["id"], update={"model": "selected-model"},
        )
        assert changed["models"] == ["selected-model", "new-model"]

        del service.settings.productivity.providers["shared"]
        service._adapter().unregister("shared")
        assert service._runtime_profile(manifest)["steerMode"] == "boundary"
        assert service._runtime_profile(new_manifest)["steerMode"] == "native"
        assert service._local_skills(manifest) == []
        await service._adapter().aclose()

    asyncio.run(scenario())


@pytest.mark.parametrize("update", [
    {"serviceTier": "fast"}, {"access": "workspace-write"}, {"approval": "auto_review"},
])
def test_live_provider_rejects_replacement_only_runtime_options(tmp_path, monkeypatch, update):
    async def scenario():
        service, old_id, _old, _new = await _replaced_live_provider(tmp_path, monkeypatch)
        with pytest.raises(ValueError):
            await service.update_runtime(thread_id=old_id, update=update)
        await service._adapter().aclose()

    asyncio.run(scenario())


def test_chat_computer_prompt_keeps_instructions_out_of_live_and_saved_display(tmp_path):
    from cleo.desktop.projection import timeline_from_events

    async def scenario():
        service = _service(tmp_path)
        manifest = service.store.create_session(
            session_id="computer-chat", space="non_productivity", project="general",
            provider="cleo", owner_type="user",
        )
        prompts = []

        async def stream(prompt, *args, **kwargs):
            prompts.append(prompt)
            yield "done"

        service._chat.agents[manifest["id"]] = SimpleNamespace(
            stream_text=stream, context_usage=SimpleNamespace(
                used_tokens=None, window_tokens=64000, input_tokens=None, output_tokens=None,
            ),
        )
        service._sync_chat = AsyncMock()
        events = []
        await service._chat.stream(TurnInput(
            manifest, "internal instructions", display_prompt="Computer use：打开浏览器",
        ), AsyncMock(side_effect=events.append))
        assert prompts == ["internal instructions"]
        assert events[0]["item"]["content"] == "Computer use：打开浏览器"
        assert timeline_from_events(service.store.read_events(manifest["id"]))[0]["content"] == (
            "Computer use：打开浏览器"
        )

    asyncio.run(scenario())


def test_chat_error_detail_survives_history_reload(tmp_path):
    from cleo.desktop.projection import timeline_from_events

    async def fail(*args, **kwargs):
        raise ValueError("Image input rejected")
        yield

    async def scenario():
        service = _service(tmp_path)
        manifest = service.store.create_session(
            session_id="failed-chat", space="non_productivity", project="general",
            provider="cleo", owner_type="user",
        )
        service._chat.agents["failed-chat"] = SimpleNamespace(stream_text=fail)
        service._sync_chat = AsyncMock()
        emit = AsyncMock()
        await service._chat.stream(TurnInput(manifest, "describe"), emit)
        # Q10: the failure ends the turn with an error event, the same text as after reload.
        assert emit.await_args_list[-1].args[0] == {
            "type": "error", "message": "Image input rejected"}
        service._sync_chat.assert_awaited_once()
        assert service._sync_chat.await_args.args[2] == "interrupted"
        items = timeline_from_events(service.store.read_events("failed-chat"))
        assert items[-1]["type"] == "notice"
        assert items[-1]["detail"] == "Image input rejected"

    asyncio.run(scenario())


@pytest.mark.parametrize("outcome", ["completed", "failed", "cancelled"])
def test_reply_timing_survives_reload_and_tracks_tools_and_waits(tmp_path, outcome):
    async def scenario():
        service = _service(tmp_path)
        service.store.create_session(
            session_id="measured", space="non_productivity", project="general",
            provider="cleo", owner_type="user",
        )
        async def stream(manifest, prompt, attachments, emit):
            service.store.append_events(
                session_id="measured", space="non_productivity", project="general", events=[
                    {"id": "timed-turn", "type": "user_message", "actor": "user",
                     "content": prompt},
                    {"id": "answer", "type": "assistant_message", "actor": "assistant",
                     "content": "unchanged answer"},
                ],
            )
            await emit({"type": "turn-started", "item": {"id": "timed-turn"}})
            await emit({"type": "upsert-item", "item": {
                "id": "tool", "type": "tool", "name": "read_file", "status": "running",
            }})
            await emit({"type": "approval-request", "request": {"id": "wait"}})
            await asyncio.sleep(0.002)
            await emit({"type": "approval-resolved", "response": {"id": "wait"}})
            await emit({"type": "upsert-item", "item": {
                "id": "tool", "type": "tool", "name": "read_file", "status": "done",
            }})
            if outcome == "cancelled":
                raise asyncio.CancelledError()
            await emit({"type": "error", "message": "test failure"} if outcome == "failed"
                       else {"type": "done", "summary": "finished"})
        service._chat = CallableRuntime(stream)
        events = []
        await service.stream_turn(
            thread_id="measured", prompt="test", attachments=[],
            emit=AsyncMock(side_effect=events.append),
        )
        timing = [event["timing"] for event in events if event["type"] == "timing"][-1]
        assert timing["status"] == outcome and timing["elapsedMs"] > 0
        detail = await service.get_timing(timing_id=timing["id"])
        assert {"tool", "wait"} <= {span["category"] for span in detail["spans"]}
        page = await service.load_timeline(thread_id="measured")
        answer = next(item for item in page["items"] if item["id"] == "answer")
        assert answer["timing"]["id"] == timing["id"]
        assert answer["timing"]["elapsedMs"] == timing["elapsedMs"]
        assert answer["content"] == "unchanged answer"
        assert not any(event["type"] == "timing" for event in service.store.read_events("measured"))
    asyncio.run(scenario())


@pytest.mark.parametrize("entry", ["resume", "switch"])
@pytest.mark.parametrize("approval", ["auto_review", "deny_all", "user"])
def test_desktop_preserves_codex_approval_policy(tmp_path, entry, approval):
    async def scenario():
        service = _service(tmp_path)
        manifest = service.store.create_session(
            session_id="approval-policy", space="productivity", project="workspace",
            provider="codex", owner_type="user", cwd=str(tmp_path / "workspace"),
        )
        adapter = SimpleNamespace(
            provider_type="codex_sdk",
            capabilities=DesktopService._capabilities("codex_sdk"),
            session_capabilities=lambda _: DesktopService._capabilities("codex_sdk"),
            session_options=lambda _: SessionOptions(
                approval_mode=approval, sandbox="workspace-write"
            ),
            update_session_options=AsyncMock(), enable_questions=AsyncMock(),
            enable_user_approvals=AsyncMock(),
        )
        service._adapter_instance = adapter
        if entry == "resume":
            await service._enable_desktop_approvals(manifest["id"], "codex")
        else:
            await service._prepare_harness(manifest, "codex", adapter, manifest["id"])
        adapter.update_session_options.assert_not_awaited()
        adapter.enable_questions.assert_awaited_once()
        adapter.enable_user_approvals.assert_awaited_once()

    asyncio.run(scenario())


def _permission_service(tmp_path):
    service = _service(tmp_path)
    adapter = FakeAdapter(service.store)
    service._adapter_instance = adapter
    for thread_id in ("permissions", "other-task"):
        service.store.create_session(
            session_id=thread_id, space="productivity", project="workspace",
            provider="codex", owner_type="user", cwd=str(tmp_path / "workspace"),
            native_session_id=f"native-{thread_id}",
        )
        service._productivity_sessions[thread_id] = SimpleNamespace(id=thread_id)
    return service, adapter


@pytest.mark.parametrize("space,provider_type", [
    ("productivity", "antigravity_sdk"), ("productivity", "acp"), ("non_productivity", "api"),
])
def test_steer_boundary_runs_serially_and_keeps_all_instructions(tmp_path, space, provider_type):
    async def scenario():
        service = _service(tmp_path)
        manifest = service.store.create_session(
            session_id="steer-boundary", space=space, project="workspace", provider="native",
            owner_type="user", cwd=str(tmp_path / "workspace"),
        )
        service._productivity_provider = lambda _: SimpleNamespace(type=provider_type)
        ready, release = asyncio.Event(), asyncio.Event()
        prompts, events = [], []

        async def stream(manifest, prompt, _attachments, emit, *, steer_ids=None):
            turn = f"turn-{len(prompts)}"
            prompts.append(prompt)
            service.store.append_events(
                session_id=manifest["id"], space=space, project="workspace", events=[{
                    "id": turn, "type": "user_message", "actor": "user", "content": prompt,
                    "data": {"steer_ids": steer_ids} if steer_ids else {},
                }],
            )
            await emit({"type": "turn-started", "item": {
                "id": turn, "type": "message", "role": "user", "content": prompt, "time": "",
            }})
            if len(prompts) == 1:
                ready.set()
                await release.wait()
            else:
                await emit({"type": "upsert-item", "item": {
                    "id": "late-old-output", "turnId": "turn-0", "type": "message",
                    "role": "assistant", "content": "old callback", "time": "",
                }})
                assert service._runs.steering[manifest["id"]].records["one"]["status"] == "sending"
            await emit({"type": "upsert-item", "item": {
                "id": turn + ":answer", "turnId": turn, "type": "message", "role": "assistant",
                "content": "response", "time": "",
            }})
            await emit({"type": "done", "summary": "response"})

        service._chat = CallableRuntime(stream)
        service._stream_productivity = stream
        task = asyncio.create_task(service.stream_turn(
            thread_id=manifest["id"], run_id="original-run", prompt="original goal",
            attachments=[], emit=AsyncMock(side_effect=events.append),
        ))
        try:
            await asyncio.wait_for(ready.wait(), 2)
            first = await service.steer_run(thread_id=manifest["id"], run_id="original-run",
                                            request_id="one", text="first constraint")
            assert first["steer"]["status"] == "queued"
            await service.steer_run(thread_id=manifest["id"], run_id="original-run",
                                    request_id="two", text="second constraint")
            assert prompts == ["original goal"]
            assert not any(event["type"] == "done" for event in events)
            release.set()
            await asyncio.wait_for(task, 3)
            assert prompts == ["original goal", "first constraint\n\nsecond constraint"]
            assert len([event for event in events if event["type"] == "done"]) == 1
            first = await service.steer_run(thread_id=manifest["id"], run_id="original-run",
                                            request_id="one", text="first constraint")
            assert first["steer"]["status"] == "received"
            assert not service._runs.tasks and not service._runs.steering
        finally:
            release.set()
            if not task.done():
                task.cancel()
            await asyncio.gather(task, return_exceptions=True)
    asyncio.run(scenario())


def test_native_steer_targets_current_run_without_bypassing_pending_approval(tmp_path):
    async def scenario():
        service, _ = _permission_service(tmp_path)
        ready, release = asyncio.Event(), asyncio.Event()

        class Adapter(FakeAdapter):
            def __init__(self):
                super().__init__(service.store)
                self.steered = []
                self.prompts = []

            async def steer(self, session_id, text, expected_turn_id):
                assert session_id == "permissions" and expected_turn_id == "native-turn"
                self.steered.append(text)

            async def prompt(self, session_id, prompt, on_event):
                self.prompts.append(prompt)
                service.store.append_events(
                    session_id=session_id, space="productivity", project="workspace", events=[{
                        "id": "original", "type": "user_message", "actor": "user",
                        "content": prompt,
                    }],
                )
                await on_event(AgentEvent(provider="codex", type="turn_started", text=prompt,
                                          data={"turnId": "original"}))
                await on_event(AgentEvent(provider="codex", type="runtime_turn_started",
                                          data={"native_turn_id": "native-turn"}))
                await on_event(AgentEvent(provider="codex", type="permission_request", data={
                    "id": "approval", "kind": "command", "command": "test-command",
                    "availableDecisions": ["accept", "decline"],
                }))
                ready.set()
                await release.wait()
                return SimpleNamespace(status="completed", response="done", error=None)

        adapter = Adapter()
        service._adapter_instance = adapter
        task = asyncio.create_task(service.stream_turn(
            thread_id="permissions", run_id="original-run", prompt="original goal",
            attachments=[], emit=AsyncMock(),
        ))
        try:
            await asyncio.wait_for(ready.wait(), 3)
            await service.steer_run(thread_id="permissions", run_id="original-run",
                                    request_id="one", text="keep original goal, change direction")
            await asyncio.wait_for(asyncio.shield(service._runs.steering["permissions"].worker), 3)
            assert adapter.steered == ["keep original goal, change direction"]
            assert adapter.resolved == []
            assert "approval" in service._runs.approvals["permissions"]
            assert not task.done() and adapter.prompts == ["original goal"]
            stale = await service.steer_run(thread_id="permissions", run_id="wrong-run",
                                            request_id="stale", text="must not run")
            assert stale["steer"]["status"] == "failed"
            other = await service.steer_run(thread_id="other-task", run_id="original-run",
                                            request_id="other", text="must not cross tasks")
            assert other["steer"]["status"] == "failed"
            assert len(adapter.steered) == 1
            await service.resolve_approval(thread_id="permissions", approval_id="approval",
                                           decision="decline")
            release.set()
            await asyncio.wait_for(task, 3)
            replay = await service.steer_run(thread_id="permissions", run_id="original-run",
                                             request_id="one", text=adapter.steered[0])
            assert replay["steer"]["status"] == "received" and len(adapter.steered) == 1
        finally:
            release.set()
            if not task.done():
                task.cancel()
            await asyncio.gather(task, return_exceptions=True)
    asyncio.run(scenario())


def test_permission_changes_are_independent_persisted_and_task_scoped(tmp_path):
    async def scenario():
        service, adapter = _permission_service(tmp_path)
        result = await service.update_runtime(
            thread_id="permissions", update={"access": "full-access"},
        )
        assert result["access"] == "full-access"
        assert result["approval"] == "auto_review"
        assert result["settingsRevision"] == 1
        assert result["pendingPermissions"] is None
        result = await service.update_runtime(
            thread_id="permissions", update={"approval": "deny_all"},
        )
        assert result["access"] == "full-access"
        assert result["approval"] == "deny_all"
        assert result["settingsRevision"] == 2
        assert adapter.updated_with == {"session_id": "permissions", "approval_mode": "deny_all"}
        saved = SessionStore(service.store.memory_root, service.settings.SESSION_INDEX_PATH)
        assert saved.load_manifest("permissions")["runtime_options"] == {
            "sandbox": "full-access", "approval_mode": "deny_all",
        }
        other = service._runtime_profile(service.store.load_manifest("other-task"))
        assert other["access"] == "workspace-write"
        assert other["approval"] == "auto_review"
        assert other["settingsRevision"] == 0

    asyncio.run(scenario())


def test_running_permissions_merge_then_apply_before_next_turn(tmp_path):
    async def scenario():
        service, adapter = _permission_service(tmp_path)
        service._runs.tasks["permissions"] = asyncio.current_task()
        await service.update_runtime(thread_id="permissions", update={"access": "read-only"})
        result = await service.update_runtime(
            thread_id="permissions", update={"approval": "user"},
        )
        assert adapter.updated_with is None
        assert (result["access"], result["approval"]) == ("workspace-write", "auto_review")
        assert result["pendingPermissions"] == {
            "provider": "codex", "access": "read-only", "approval": "user",
        }
        service._runs.tasks.clear()
        events = []

        async def stream(manifest, *_):
            assert manifest["runtime_options"] == {"sandbox": "read-only", "approval_mode": "user"}
            assert manifest["pending_runtime_permissions"] is None
            assert [event["type"] for event in events] == ["queried", "runtime"]

        service._stream_productivity = stream
        await service.stream_turn(
            thread_id="permissions", prompt="hello", attachments=[],
            emit=AsyncMock(side_effect=events.append),
        )
        assert events[1]["runtime"]["settingsRevision"] == 3
        assert events[1]["runtime"]["pendingPermissions"] is None
        assert not service._runs.tasks

    asyncio.run(scenario())


def test_pending_permissions_can_be_discarded_and_old_snapshot_cannot_reapply(tmp_path):
    async def scenario():
        service, adapter = _permission_service(tmp_path)
        service._runs.tasks["permissions"] = asyncio.current_task()
        await service.update_runtime(thread_id="permissions", update={"access": "full-access"})
        reserved = service.store.load_manifest("permissions")
        result = await service.update_runtime(
            thread_id="permissions", update={"discardPendingPermissions": True},
        )
        assert result["pendingPermissions"] is None
        await service._apply_pending_permissions(reserved)
        assert adapter.updated_with is None
        assert result["access"] == "workspace-write"
        await service.update_runtime(thread_id="permissions", update={"access": "read-only"})
        await service._apply_pending_permissions(reserved)
        assert adapter.updated_with is None
        pending = service.store.load_manifest("permissions")["pending_runtime_permissions"]
        assert pending["options"] == {"sandbox": "read-only"}

    asyncio.run(scenario())


def test_permission_failure_preserves_pending_choice_and_blocks_turn(tmp_path):
    async def scenario():
        service, adapter = _permission_service(tmp_path)
        service._runs.tasks["permissions"] = asyncio.current_task()
        await service.update_runtime(thread_id="permissions", update={"access": "read-only"})
        service._runs.tasks.clear()
        adapter.update_session_options = AsyncMock(
            side_effect=ValueError("runtime rejected policy"),
        )
        service._stream_productivity = AsyncMock()
        with pytest.raises(ValueError, match="runtime rejected policy"):
            await service.stream_turn(
                thread_id="permissions", prompt="hello", attachments=[], emit=AsyncMock(),
            )
        service._stream_productivity.assert_not_awaited()
        result = service._runtime_profile(service.store.load_manifest("permissions"))
        assert result["access"] == "workspace-write"
        assert result["pendingPermissions"]["access"] == "read-only"
        assert not service._runs.tasks

    asyncio.run(scenario())


@pytest.mark.parametrize("update", [
    {"access": "danger-full-access"}, {"approval": "auto_allow"}, {"access": None},
])
def test_permission_validation_rejects_unknown_codex_modes(tmp_path, update):
    async def scenario():
        service, adapter = _permission_service(tmp_path)
        with pytest.raises(ValueError, match="不支持的权限选项"):
            await service.update_runtime(thread_id="permissions", update=update)
        assert adapter.updated_with is None
    asyncio.run(scenario())


def test_permissions_cannot_be_transferred_to_another_harness(tmp_path):
    async def scenario():
        service, adapter = _permission_service(tmp_path)
        service.store.update_manifest("permissions", pending_runtime_permissions={
            "provider": "old-provider", "options": {"sandbox": "full-access"},
        })
        with pytest.raises(ValueError, match="之前的运行后端"):
            await service._apply_pending_permissions(service.store.load_manifest("permissions"))
        assert adapter.updated_with is None
        result = await service.update_runtime(
            thread_id="permissions", update={"discardPendingPermissions": True},
        )
        assert result["pendingPermissions"] is None
    asyncio.run(scenario())


def test_concurrent_streams_and_late_cancellation_are_task_scoped(tmp_path, monkeypatch):
    async def scenario():
        service = _service(tmp_path)
        for name in ["one", "two"]:
            service.store.create_session(
                session_id=name, space="productivity", project=name,
                provider="codex", owner_type="user", cwd=str(tmp_path / name),
            )
        started = {name: asyncio.Event() for name in ["one", "two"]}
        release = {name: asyncio.Event() for name in ["one", "two"]}
        cancelled = []

        async def stream(manifest, _prompt, _attachments, emit):
            name = manifest["id"]
            started[name].set()
            try:
                await release[name].wait()
                await emit({"type": "done", "summary": name})
            except asyncio.CancelledError:
                cancelled.append(name)
                raise

        monkeypatch.setattr(service, "_stream_productivity", stream)
        messages = {name: [] for name in started}

        async def emit_one(event):
            messages["one"].append(event)

        async def emit_two(event):
            messages["two"].append(event)

        one = asyncio.create_task(service.stream_turn(thread_id="one", prompt="A", attachments=[],
                                                     run_id="run-one", emit=emit_one))
        two = asyncio.create_task(service.stream_turn(thread_id="two", prompt="B", attachments=[],
                                                     run_id="run-two", emit=emit_two))
        try:
            await asyncio.wait_for(asyncio.gather(*(event.wait() for event in started.values())), 2)
            with pytest.raises(RuntimeError, match="尚未结束"):
                await service.stream_turn(
                    thread_id="one", prompt="/rename forbidden", attachments=[],
                    run_id="another-run", emit=emit_one,
                )
            result = await service.cancel_run(thread_id="one", run_id="old-run")
            assert result == {"cancelled": False}
            assert not one.done() and not two.done()
            await service.cancel_run(thread_id="two", run_id="run-two")
            assert cancelled == ["two"] and not one.done()
            release["one"].set()
            await asyncio.gather(one, two)
            assert any(event.get("summary") == "one" for event in messages["one"])
            assert not any(event.get("summary") == "one" for event in messages["two"])
            assert service._runs.tasks == {}
        finally:
            for task in [one, two]:
                if not task.done():
                    task.cancel()
            await asyncio.gather(one, two, return_exceptions=True)

    asyncio.run(scenario())


def test_parallel_workspace_edits_do_not_create_a_cross_task_undo(tmp_path):
    async def scenario():
        service = _service(tmp_path)
        root = tmp_path / "workspace"
        nested = root / "nested"
        nested.mkdir()
        for arguments in [
            ["init"], ["config", "user.name", "Fixture"],
            ["config", "user.email", "fixture@example.invalid"],
        ]:
            subprocess.run(["git", *arguments], cwd=root, check=True, capture_output=True)
        (root / "original.txt").write_text("original", encoding="utf-8")
        subprocess.run(["git", "add", "."], cwd=root, check=True, capture_output=True)
        subprocess.run(
            ["git", "commit", "-m", "fixture"], cwd=root, check=True, capture_output=True
        )
        ready = {name: asyncio.Event() for name in ["one", "two"]}
        release = asyncio.Event()
        for name, cwd in [("one", root), ("two", nested)]:
            service.store.create_session(session_id=name, space="productivity", project=name,
                                         provider="codex", owner_type="user", cwd=str(cwd))
            service._productivity_sessions[name] = object()

        class Adapter(FakeProviderMetadata):
            async def prompt(self, session_id, _prompt, *, on_event):
                ready[session_id].set()
                await release.wait()
                (root / f"{session_id}.txt").write_text(session_id, encoding="utf-8")
                return SimpleNamespace(response=session_id, status="completed", error=None)

        service._adapter_instance = Adapter()

        async def emit(_event):
            pass

        tasks = [
            asyncio.create_task(service.stream_turn(
                thread_id=name, prompt=name, attachments=[], emit=emit
            )) for name in ready
        ]
        try:
            await asyncio.wait_for(asyncio.gather(*(event.wait() for event in ready.values())), 5)
            assert len(set(service._runs.workspaces.values())) == 1
            with pytest.raises(ValueError, match="正在运行"):
                await service.undo_changes(thread_id="one")
            with pytest.raises(ValueError, match="正在运行"):
                await service.reset_workspace()
            release.set()
            await asyncio.gather(*tasks)
            for name in ready:
                manifest = service.store.load_manifest(name)
                assert manifest["undo_checkpoint"] is None
                assert not any(
                    event["type"] == "turn_diff" for event in service.store.read_events(name)
                )
                with pytest.raises(ValueError, match="共用工作区"):
                    await service.undo_changes(thread_id=name)
                assert (root / f"{name}.txt").read_text(encoding="utf-8") == name
        finally:
            release.set()
            for task in tasks:
                if not task.done():
                    task.cancel()
            await asyncio.gather(*tasks, return_exceptions=True)

    asyncio.run(scenario())


def test_workspace_restores_an_active_empty_chat_beyond_the_recent_limit(tmp_path):
    async def scenario():
        service = _service(tmp_path)
        service.store.create_session(
            session_id="running-chat", space="non_productivity", project="general",
            provider="openai", owner_type="user",
        )
        for index in range(100):
            service.store.create_session(
                session_id=f"recent-{index}", space="productivity", project="workspace",
                provider="codex", owner_type="user", cwd=str(tmp_path / "workspace"),
            )
        service._runs.tasks["running-chat"] = asyncio.current_task()
        service._runs.run_ids["running-chat"] = "still-running"
        service.runtime.current_thread_id = "recent-99"
        snapshot = await service.load_workspace()
        thread = next(thread for thread in snapshot["threads"] if thread["id"] == "running-chat")
        assert thread["activeRunId"] == "still-running"
        assert thread["status"] == "running"
        assert thread["items"] == []
        await service.load_thread(thread_id="running-chat", activate=False)
        assert service.runtime.current_thread_id == "recent-99"

    asyncio.run(scenario())


def test_sidebar_lists_the_conversation_last_written_to_first(tmp_path):
    """#248: sending a message moves a conversation up; opening, replies and renames do not."""
    async def scenario():
        service = _service(tmp_path)
        for name in ("older", "newer"):
            service.store.create_session(
                session_id=name, space="non_productivity", project="general",
                provider="cleo", owner_type="user",
            )
            service.store.append_event(
                space="non_productivity", project="general", session_id=name,
                event_type="assistant_message", actor="assistant", content="welcome",
            )
            await asyncio.sleep(0.002)

        async def stream(manifest, prompt, attachments, emit):
            service.store.append_events(
                session_id=manifest["id"], space="non_productivity", project="general", events=[
                    {"type": "user_message", "actor": "user", "content": prompt},
                    {"type": "assistant_message", "actor": "assistant", "content": "ok"},
                ],
            )
            await emit({"type": "done", "summary": "ok"})
        service._chat = CallableRuntime(stream)

        async def order():
            snapshot = await service.load_workspace()
            return [thread["id"] for thread in snapshot["threads"]
                    if thread["id"] in {"older", "newer"}]

        # A conversation nobody wrote to yet is listed by when it was made.
        assert await order() == ["newer", "older"]
        # Opening it, a reply arriving later and a rename leave it where it is.
        await service.load_thread(thread_id="older")
        service.store.append_event(
            space="non_productivity", project="general", session_id="older",
            event_type="assistant_message", actor="assistant", content="late reply",
        )
        service.store.update_manifest("older", title="renamed")
        assert await order() == ["newer", "older"]
        events = []
        await service.stream_turn(thread_id="older", prompt="/rename again", attachments=[],
                                  emit=AsyncMock(side_effect=events.append))
        assert await order() == ["newer", "older"]
        assert not any(event["type"] == "queried" for event in events)

        # Sending it a message does, and the window is told when.
        await service.stream_turn(thread_id="older", prompt="hello", attachments=[],
                                  emit=AsyncMock(side_effect=events.append))
        assert await order() == ["older", "newer"]
        queried = [event for event in events if event["type"] == "queried"]
        snapshot = await service.load_workspace()
        listed = {thread["id"]: thread for thread in snapshot["threads"]}
        assert [event["lastQueryAt"] for event in queried] == [listed["older"]["lastQueryAt"]]
        assert listed["older"]["lastQueryAt"] > listed["newer"]["lastQueryAt"]

        # A rebuilt index (the manifests are the source of truth) keeps the order.
        service.store.rebuild_index()
        assert await order() == ["older", "newer"]

    asyncio.run(scenario())


def test_conversations_from_before_248_are_dated_by_their_last_message(tmp_path):
    """Sessions saved before #248 get ``last_query_at`` once, from their event logs."""
    import json

    store = SessionStore(tmp_path / "memory")
    for name in ("talked", "silent", "fresh"):
        store.create_session(session_id=name, space="productivity", project="workspace",
                             provider="codex", owner_type="user")
    store.append_event(space="productivity", project="workspace", session_id="talked",
                       event_type="user_message", actor="agent", content="hi",
                       created_at="2026-01-02T00:00:00+00:00")
    store.append_event(space="productivity", project="workspace", session_id="talked",
                       event_type="assistant_message", actor="assistant", content="hello")
    for name in ("talked", "silent"):
        manifest = store.load_manifest(name)
        del manifest["last_query_at"]
        manifest["last_used_at"] = "2030-01-01T00:00:00+00:00"
        path = tmp_path / "memory" / "productivity/projects/workspace/sessions" / name
        (path / "manifest.json").write_text(json.dumps(manifest), encoding="utf-8")
    store.rebuild_index()
    fresh = store.load_manifest("fresh")["last_query_at"]

    assert store.backfill_last_query() == 2
    assert store.load_manifest("talked")["last_query_at"] == "2026-01-02T00:00:00+00:00"
    silent = store.load_manifest("silent")
    assert silent["last_query_at"] == silent["created_at"]
    assert store.load_manifest("fresh")["last_query_at"] == fresh
    rows = {row["id"]: row for row in store.list_sessions()}
    assert rows["talked"]["last_query_at"] == "2026-01-02T00:00:00+00:00"
    assert store.backfill_last_query() == 0


def test_deleted_connection_does_not_hide_saved_conversation(tmp_path):
    service = _service(tmp_path)
    snapshot = {"provider": "openai", "model": "original-model", "max_tokens": 64000}
    runtime = service._runtime_profile({
        "space": "non_productivity",
        "runtime_options": {"agent_profile": "removed", "chat_profile": snapshot},
    })
    assert runtime["model"] == "original-model"
    assert runtime["provider"] == "openai"


def test_model_connection_mutations_refuse_to_restart_an_active_task(tmp_path):
    service = _service(tmp_path)
    service._runs.tasks["active"] = object()

    async def exercise():
        with pytest.raises(ValueError, match="任务完成"):
            await service.remove_model_connection(profile_id="secondary")
        with pytest.raises(ValueError, match="任务完成"):
            await service.select_chat_model(profile_id="secondary", model="chat-secondary")

    asyncio.run(exercise())


def test_remove_connection_blocks_the_current_conversation(tmp_path):
    service = _service(tmp_path)
    service.store.create_session(
        session_id="current-chat", space="non_productivity", project="general",
        provider="cleo", owner_type="user",
    )
    service.store.update_manifest("current-chat", runtime_options={"agent_profile": "secondary"})
    service.runtime.current_thread_id = "current-chat"

    async def exercise():
        with pytest.raises(ValueError, match="当前对话"):
            await service.remove_model_connection(profile_id="secondary")

    asyncio.run(exercise())


def test_agent_instructions_use_active_non_productivity_root(tmp_path: Path) -> None:
    async def scenario() -> None:
        service = _service(tmp_path)
        path = service.settings.active_directory_profile.root_path / "AGENTS.md"
        path.write_text("# Existing instructions\n", encoding="utf-8")

        loaded = await service.get_agent_instructions()
        assert loaded == {
            "path": str(path),
            "content": "# Existing instructions\n",
            "exists": True,
        }

        service._chat.agents["chat-thread"] = object()
        service._chat.restored.add("chat-thread")
        saved = await service.save_agent_instructions(content="# Updated instructions\n")

        assert saved == {
            "path": str(path),
            "content": "# Updated instructions\n",
            "exists": True,
        }
        assert path.read_bytes() == b"# Updated instructions\n"
        assert path.read_text(encoding="utf-8") == "# Updated instructions\n"
        assert service._chat.agents == {}
        assert service._chat.restored == set()

    asyncio.run(scenario())


def test_workspace_snapshot_and_chat_commands_use_real_session_store(tmp_path: Path) -> None:
    async def scenario() -> None:
        service = _service(tmp_path)
        initial = await service.load_workspace()
        assert initial["backend"]["mode"] == "local"
        assert initial["backend"]["commands"] == {
            "chat": list(CHAT_COMMANDS),
            "productivity": list(PRODUCTIVITY_COMMANDS),
        }
        assert initial["threads"] == []

        thread = await service.create_thread(
            space="chat",
            project_id_value="chat:general",
        )
        assert thread["projectId"] == "chat:general"
        assert service.store.load_manifest(thread["id"])["provider"] == "cleo"

        events = []

        async def emit(event):
            events.append(event)

        await service.stream_turn(
            thread_id=thread["id"],
            prompt="/rename Desktop session",
            attachments=[],
            emit=emit,
        )
        assert service.store.load_manifest(thread["id"])["title"] == "Desktop session"
        assert any(event["type"] == "refresh" for event in events)

        events.clear()
        await service.stream_turn(
            thread_id=thread["id"],
            prompt="/project move desktop",
            attachments=[],
            emit=emit,
        )
        assert service.store.load_manifest(thread["id"])["project"] == "desktop"
        assert any(event["type"] == "done" for event in events)

        service.store.append_event(
            space="non_productivity",
            project="desktop",
            session_id=thread["id"],
            event_type="user_message",
            actor="user",
            content="Keep this renamed session in desktop history",
        )

        snapshot = await service.load_workspace()
        assert snapshot["threads"][0]["title"] == "Desktop session"
        assert snapshot["threads"][0]["projectId"] == "chat:desktop"

    asyncio.run(scenario())


def test_workspace_hides_empty_chat_sessions_and_loads_saved_history(tmp_path: Path) -> None:
    async def scenario() -> None:
        service = _service(tmp_path)
        empty = await service.create_thread(
            space="chat",
            project_id_value="chat:general",
        )
        history = await service.create_thread(
            space="chat",
            project_id_value="chat:general",
        )
        service.store.sync_langchain_messages(
            session_id=history["id"],
            space="non_productivity",
            project="general",
            messages=[
                HumanMessage(content="Remember the saved question", id="human-saved"),
                AIMessage(content="The saved answer is available", id="ai-saved"),
            ],
            status="completed",
        )

        snapshot = await service.load_workspace()

        assert [thread["id"] for thread in snapshot["threads"]] == [history["id"]]
        assert empty["id"] not in {thread["id"] for thread in snapshot["threads"]}

        loaded = await service.load_thread(thread_id=history["id"])

        assert [item["content"] for item in loaded["items"] if item["type"] == "message"] == [
            "Remember the saved question",
            "The saved answer is available",
        ]
        assert service.runtime.current_thread_id == history["id"]

    asyncio.run(scenario())


def test_productivity_thread_restores_nested_repo_diff_from_latest_turn(tmp_path: Path) -> None:
    async def scenario() -> None:
        service = _service(tmp_path)
        session_id = "nested-repo-diff"
        service.store.create_session(
            session_id=session_id,
            space="productivity",
            project="workspace",
            provider="codex",
            owner_type="user",
            native_session_id="native-nested",
            cwd=str(tmp_path / "workspace"),
        )
        diff = """diff --git a/nested/file.txt b/nested/file.txt
--- a/nested/file.txt
+++ b/nested/file.txt
@@ -1 +1 @@
-before
+after
"""
        service.store.append_events(
            space="productivity",
            project="workspace",
            session_id=session_id,
            events=[
                {"type": "user_message", "actor": "user", "content": "edit nested repo"},
                {
                    "type": "file_change",
                    "actor": "codex",
                    "content": diff,
                    "data": {
                        "provider_event_type": "turn/diff/updated",
                        "payload": {"diff": diff},
                    },
                },
                {"type": "session_completed", "actor": "system"},
            ],
        )

        thread = await service._thread(service.store.load_manifest(session_id))

        assert [change["path"] for change in thread["changes"]] == ["nested/file.txt"]

    asyncio.run(scenario())


def test_delegated_subtask_reads_as_running_while_its_parent_run_is_live(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    async def scenario() -> None:
        service = _service(tmp_path)
        for session_id in ("parent-task", "agent_child"):
            service.store.create_session(
                session_id=session_id, space="productivity", project="workspace", provider="codex",
                owner_type="user" if session_id == "parent-task" else "agent",
                native_session_id=f"native-{session_id}", cwd=str(tmp_path / "workspace"),
            )
        service.store.update_manifest(
            "agent_child", parent_session_id="parent-task", routing_task_id="task_1", status="running",
        )
        live = {"parent-task"}
        monkeypatch.setattr(service._runs, "is_running", lambda thread_id: thread_id in live)

        child = await service._thread(service.store.load_manifest("agent_child"), include_history=False)
        assert child["status"] == "running"
        assert child["parentId"] == "parent-task" and child["routingTaskId"] == "task_1"
        # A grandchild runs inside the same root run.
        service.store.create_session(
            session_id="agent_grandchild", space="productivity", project="workspace", provider="codex",
            owner_type="agent", native_session_id="native-grandchild", cwd=str(tmp_path / "workspace"),
        )
        service.store.update_manifest(
            "agent_grandchild", parent_session_id="agent_child", routing_task_id="task_2", status="running",
        )
        grandchild = await service._thread(service.store.load_manifest("agent_grandchild"), include_history=False)
        assert grandchild["status"] == "running"
        # Once the parent run is gone, a child still marked running was interrupted.
        live.clear()
        child = await service._thread(service.store.load_manifest("agent_child"), include_history=False)
        assert child["status"] == "attention"

    asyncio.run(scenario())


def test_productivity_turn_persists_and_emits_exact_change_history(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    async def scenario() -> None:
        service = _service(tmp_path)
        session_id = "turn-history"
        service.store.create_session(
            session_id=session_id,
            space="productivity",
            project="workspace",
            provider="codex",
            owner_type="user",
            native_session_id="native-history",
            cwd=str(tmp_path / "workspace"),
        )
        service._productivity_sessions[session_id] = object()
        diff = """diff --git a/history.py b/history.py
--- a/history.py
+++ b/history.py
@@ -1 +1 @@
-before
+after
"""

        class Checkpoint:
            def to_dict(self):
                return {"checkpoint": "saved"}

        checkpoint = Checkpoint()
        monkeypatch.setattr("cleo.desktop.service.create_git_checkpoint", lambda *_args: checkpoint)
        monkeypatch.setattr("cleo.desktop.service.finalize_git_checkpoint", lambda value: value)
        monkeypatch.setattr("cleo.desktop.service.read_git_checkpoint_diff", lambda _value: diff)
        monkeypatch.setattr("cleo.desktop.service.read_git_diff", lambda _cwd: "")

        class Adapter(FakeProviderMetadata):
            async def prompt(self, _session_id, _prompt, *, on_event):
                return SimpleNamespace(response="done", status="completed", error=None)

        service._adapter_instance = Adapter()
        emitted: list[dict] = []

        async def emit(event):
            emitted.append(event)

        await service._stream_productivity(
            service.store.load_manifest(session_id),
            "review this exact turn",
            [],
            emit,
        )

        stored = service.store.read_events(session_id)
        turn_diff = next(event for event in stored if event["type"] == "turn_diff")
        history_event = next(event for event in emitted if event["type"] == "change-history")
        assert turn_diff["content"] == diff
        assert turn_diff["data"]["title"] == "review this exact turn"
        assert history_event["changeSet"]["id"] == turn_diff["id"]
        assert history_event["changeSet"]["changes"][0]["path"] == "history.py"

    asyncio.run(scenario())


def test_productivity_turn_emits_streamed_history_without_git_checkpoint(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    async def scenario() -> None:
        service = _service(tmp_path)
        session_id = "streamed-turn-history"
        service.store.create_session(
            session_id=session_id,
            space="productivity",
            project="workspace",
            provider="codex",
            owner_type="user",
            native_session_id="native-streamed-history",
            cwd=str(tmp_path / "workspace"),
        )
        service._productivity_sessions[session_id] = object()
        diff = """diff --git a/fallback.py b/fallback.py
--- a/fallback.py
+++ b/fallback.py
@@ -1 +1 @@
-before
+after
"""
        monkeypatch.setattr("cleo.desktop.service.create_git_checkpoint", lambda *_args: None)
        monkeypatch.setattr("cleo.desktop.service.read_git_diff", lambda _cwd: None)

        class Adapter(FakeProviderMetadata):
            async def prompt(self, _session_id, _prompt, *, on_event):
                await on_event(
                    AgentEvent(
                        provider="codex",
                        type="file_change",
                        text=diff,
                        data={"provider_event_type": "turn/diff/updated"},
                    )
                )
                return SimpleNamespace(response="done", status="completed", error=None)

        service._adapter_instance = Adapter()
        emitted: list[dict] = []

        async def emit(event):
            emitted.append(event)

        await service._stream_productivity(
            service.store.load_manifest(session_id),
            "review the fallback turn",
            [],
            emit,
        )

        history_event = next(event for event in emitted if event["type"] == "change-history")
        assert history_event["changeSet"]["title"] == "review the fallback turn"
        assert history_event["changeSet"]["changes"][0]["path"] == "fallback.py"

    asyncio.run(scenario())


def test_productivity_turn_warns_when_the_undo_record_cannot_be_saved(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Q12: a failed Git checkpoint used to be logged only for debugging."""

    async def scenario() -> None:
        service = _service(tmp_path)
        session_id = "checkpoint-failure"
        service.store.create_session(
            session_id=session_id, space="productivity", project="workspace",
            provider="codex", owner_type="user", cwd=str(tmp_path / "workspace"),
        )
        service._productivity_sessions[session_id] = object()

        def fail(*_args):
            raise RuntimeError("Git 无法保存回退记录。Filename too long")

        monkeypatch.setattr("cleo.desktop.service.create_git_checkpoint", fail)
        monkeypatch.setattr("cleo.desktop.service.read_git_diff", lambda _cwd: None)

        class Adapter(FakeProviderMetadata):
            async def prompt(self, _session_id, _prompt, *, on_event):
                return SimpleNamespace(response="done", status="completed", error=None)

        service._adapter_instance = Adapter()
        emitted: list[dict] = []

        async def emit(event):
            emitted.append(event)

        await service._stream_productivity(
            service.store.load_manifest(session_id), "change a file", [], emit,
        )
        notice = next(event["item"] for event in emitted if event["type"] == "upsert-item"
                      and event["item"].get("type") == "notice")
        assert notice["title"] == "这一轮无法撤销" and notice["tone"] == "warning"
        assert "Filename too long" in notice["detail"]
        assert emitted[-1]["type"] == "done"

    asyncio.run(scenario())


def test_acp_completed_tool_refreshes_changes_before_turn_finishes(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    async def scenario() -> None:
        service = _service(tmp_path)
        service.settings.productivity = SimpleNamespace(
            default_provider="opencode",
            providers={
                "opencode": SimpleNamespace(
                    enabled=True,
                    type="acp",
                    model=None,
                    models=[],
                    options=SimpleNamespace(),
                )
            },
            provider=lambda name: service.settings.productivity.providers[name],
        )
        session_id = "acp-live-changes"
        service.store.create_session(
            session_id=session_id,
            space="productivity",
            project="workspace",
            provider="opencode",
            owner_type="user",
            native_session_id="native-acp",
            cwd=str(tmp_path / "workspace"),
        )
        service._productivity_sessions[session_id] = object()
        order: list[str] = []
        diff = """diff --git a/app.py b/app.py
--- a/app.py
+++ b/app.py
@@ -1 +1 @@
-before
+after
"""

        class Adapter(FakeProviderMetadata):
            provider_type = "acp"

            async def prompt(self, _session_id, _prompt, *, on_event):
                await on_event(
                    AgentEvent(
                        provider="opencode",
                        type="tool_result",
                        data={
                            "provider_event_type": "tool_call_update",
                            "payload": {"toolCallId": "call-1", "status": "in_progress"},
                        },
                    )
                )
                await on_event(
                    AgentEvent(
                        provider="opencode",
                        type="tool_result",
                        data={
                            "provider_event_type": "tool_call_update",
                            "payload": {"toolCallId": "call-1", "status": "completed"},
                        },
                    )
                )
                order.append("prompt-return")
                return SimpleNamespace(response="done", status="completed", error=None)

        service._adapter_instance = Adapter()

        def read_diff(_cwd):
            order.append("git-scan")
            return diff

        monkeypatch.setattr("cleo.desktop.service.read_git_diff", read_diff)

        async def emit(event):
            order.append(event["type"])

        await service._stream_productivity(
            service.store.load_manifest(session_id),
            "edit app.py",
            [],
            emit,
        )

        assert order.index("changes") < order.index("prompt-return")
        assert order.count("git-scan") == 2

    asyncio.run(scenario())


def test_restore_chat_backups_copies_recoverable_history_without_deleting_backup(
    tmp_path: Path,
) -> None:
    async def scenario() -> None:
        service = _service(tmp_path)
        backup_memory = (
            tmp_path
            / "backups"
            / "memory-reset-20260724-120000-test"
            / "memory"
        )
        backup_store = SessionStore(backup_memory)
        backup_store.sync_langchain_messages(
            session_id="local-saved-backup",
            space="non_productivity",
            project="general",
            messages=[
                HumanMessage(content="Restore this question", id="human-backup"),
                AIMessage(content="Restore this answer", id="ai-backup"),
            ],
            status="completed",
        )
        backup_events = (
            backup_memory
            / "non_productivity"
            / "projects"
            / "general"
            / "sessions"
            / "local-saved-backup"
            / "events.jsonl"
        )

        before = await service.load_workspace()
        assert before["threads"] == []
        assert before["backend"]["recoverableChatBackups"] == 1

        restored = await service.restore_chat_backups()

        assert backup_events.is_file()
        assert restored["backend"]["recoverableChatBackups"] == 0
        assert len(restored["threads"]) == 1
        assert [
            item["content"]
            for item in restored["threads"][0]["items"]
            if item["type"] == "message"
        ] == ["Restore this question", "Restore this answer"]
        assert [
            message.content
            for message in service.store.load_langchain_messages(restored["threads"][0]["id"])
        ] == ["Restore this question", "Restore this answer"]

    asyncio.run(scenario())


def test_create_productivity_thread_uses_selected_workspace(tmp_path: Path) -> None:
    async def scenario() -> None:
        service = _service(tmp_path)
        adapter = FakeAdapter(service.store)
        service._adapter_instance = adapter
        selected = tmp_path / "selected-project"
        selected.mkdir()

        thread = await service.create_thread(
            space="productivity",
            project_id_value="",
            project_path=str(selected),
            effort="low",
        )

        assert adapter.created_with == {
            "provider": "codex",
            "project_path": str(selected.resolve()),
            "model": "gpt-test",
            "project": "selected-project",
            # The effort travels with the launch so a harness that fixes it there starts once.
            "options": SessionOptions(model="gpt-test", effort="low"),
        }
        assert thread["projectId"] == "productivity:selected-project"
        assert thread["runtime"]["effort"] == "low"
        assert thread["runtime"]["approval"] == "auto_review"
        assert adapter.approvals_enabled == [thread["id"]]
        assert adapter.updated_with == {
            "session_id": thread["id"],
            "effort": "low",
        }
        runtime = await service.update_runtime(
            thread_id=thread["id"],
            update={"effort": "high"},
        )
        assert runtime["effort"] == "high"
        assert adapter.updated_with == {
            "session_id": thread["id"],
            "effort": "high",
        }
        assert service.store.load_manifest(thread["id"])["cwd"] == str(selected.resolve())

    asyncio.run(scenario())


def test_codex_speed_is_created_updated_and_projected_from_saved_options(tmp_path):
    async def scenario():
        service = _service(tmp_path)
        adapter = FakeAdapter(service.store)
        service._adapter_instance = adapter
        thread = await service.create_thread(
            space="productivity", project_id_value="productivity:workspace",
            project_path=str(tmp_path / "workspace"), service_tier="fast",
        )
        assert thread["runtime"]["supportsFastMode"] is True
        assert thread["runtime"]["serviceTier"] == "fast"
        assert adapter.updated_with["service_tier"] == "fast"
        result = await service.update_runtime(
            thread_id=thread["id"], update={"serviceTier": "default"},
        )
        assert result["serviceTier"] == "default"
        manifest = service.store.load_manifest(thread["id"])
        assert manifest["runtime_options"]["service_tier"] == "default"
        assert service._runtime_profile(manifest)["serviceTier"] == "default"
        for tier in ("default", "fast", "ultrafast"):
            service._validate_service_tier(service._capabilities("codex_sdk"), tier)
        ultrafast = await service.update_runtime(
            thread_id=thread["id"], update={"serviceTier": "ultrafast"},
        )
        assert ultrafast["serviceTier"] == "ultrafast"
        assert adapter.updated_with["service_tier"] == "ultrafast"
        for provider, tier in [("claude_sdk", "fast"), ("codex_sdk", "invalid")]:
            with pytest.raises(ValueError, match="速度档位"):
                service._validate_service_tier(service._capabilities(provider), tier)

    asyncio.run(scenario())


def test_desktop_forwards_approval_decisions_to_active_codex_session(tmp_path: Path) -> None:
    async def scenario() -> None:
        service = _service(tmp_path)
        adapter = FakeAdapter(service.store)
        service._adapter_instance = adapter
        selected = tmp_path / "approval-project"
        selected.mkdir()
        thread = await service.create_thread(
            space="productivity",
            project_id_value="",
            project_path=str(selected),
        )

        result = await service.resolve_approval(
            thread_id=thread["id"],
            approval_id="approval-1",
            decision="accept",
        )

        assert result == {"id": "approval-1", "decision": "accept"}
        assert adapter.resolved == [(thread["id"], "approval-1", "accept")]

    asyncio.run(scenario())


def test_registered_project_directories_drive_both_agent_spaces(tmp_path: Path) -> None:
    async def scenario() -> None:
        service = _service(tmp_path)
        productivity_path = tmp_path / "mapped-productivity"
        chat_path = tmp_path / "mapped-chat"
        productivity_path.mkdir()
        chat_path.mkdir()

        productivity_snapshot = await service.add_project(
            space="productivity", project_path=str(productivity_path)
        )
        chat_snapshot = await service.add_project(space="chat", project_path=str(chat_path))

        assert productivity_snapshot["selectedProjectId"] == "productivity:mapped-productivity"
        assert chat_snapshot["selectedProjectId"] == "chat:mapped-chat"

        assert next(
            project
            for project in productivity_snapshot["projects"]
            if project["id"] == "productivity:mapped-productivity"
        )["path"] == str(productivity_path.resolve())
        assert next(
            project
            for project in chat_snapshot["projects"]
            if project["id"] == "chat:mapped-chat"
        )["path"] == str(chat_path.resolve())

        adapter = FakeAdapter(service.store)
        service._adapter_instance = adapter
        productivity_thread = await service.create_thread(
            space="productivity",
            project_id_value="productivity:mapped-productivity",
        )
        chat_thread = await service.create_thread(
            space="chat",
            project_id_value="chat:mapped-chat",
        )

        assert adapter.created_with["project_path"] == str(productivity_path.resolve())
        assert service.store.load_manifest(productivity_thread["id"])["cwd"] == str(
            productivity_path.resolve()
        )
        assert service.store.load_manifest(chat_thread["id"])["cwd"] == str(
            chat_path.resolve()
        )

        captured_agent_options = {}

        class FakeGraph:
            async def aget_state(self, _config):
                return SimpleNamespace(values={"messages": []})

        class FakeChatAgent:
            deepagent = FakeGraph()
            context_usage = SimpleNamespace(
                used_tokens=0,
                window_tokens=64_000,
                input_tokens=0,
                output_tokens=0,
            )

            async def stream_text(self, *_args, **_kwargs):
                yield "done"

        def create_chat_agent(**options):
            captured_agent_options.update(options)
            return FakeChatAgent()

        service._agent_factory = create_chat_agent

        async def emit(_event):
            return None

        await service.stream_turn(
            thread_id=chat_thread["id"],
            prompt="work in this project",
            attachments=[],
            emit=emit,
        )

        assert captured_agent_options["project_path"] == str(chat_path.resolve())
        assert captured_agent_options["session_store"] is service.store

    asyncio.run(scenario())


def test_remove_project_hides_history_without_deleting_it_and_reopen_restores_it(
    tmp_path: Path,
) -> None:
    async def scenario() -> None:
        service = _service(tmp_path)
        adapter = FakeAdapter(service.store)
        service._adapter_instance = adapter
        selected = tmp_path / "removable-project"
        selected.mkdir()
        await service.add_project(space="productivity", project_path=str(selected))
        thread = await service.create_thread(
            space="productivity",
            project_id_value="productivity:removable-project",
        )

        removed = await service.remove_project(
            project_id_value="productivity:removable-project"
        )

        assert "productivity:removable-project" not in {
            project["id"] for project in removed["projects"]
        }
        assert thread["id"] not in {item["id"] for item in removed["threads"]}
        assert service.store.load_manifest(thread["id"])["cwd"] == str(selected.resolve())
        assert selected.is_dir()

        restored = await service.add_project(space="productivity", project_path=str(selected))

        assert "productivity:removable-project" in {
            project["id"] for project in restored["projects"]
        }
        assert thread["id"] in {item["id"] for item in restored["threads"]}

    asyncio.run(scenario())


def test_delete_thread_handles_chat_and_productivity_sessions(tmp_path: Path) -> None:
    async def scenario() -> None:
        service = _service(tmp_path)
        first = await service.create_thread(
            space="chat",
            project_id_value="chat:general",
        )
        service.store.append_event(
            space="non_productivity",
            project="general",
            session_id=first["id"],
            event_type="user_message",
            actor="user",
            content="Keep this thread as the replacement",
        )
        second = await service.create_thread(
            space="chat",
            project_id_value="chat:general",
        )
        service.store.append_event(
            space="non_productivity",
            project="general",
            session_id=second["id"],
            event_type="user_message",
            actor="user",
            content="Delete this active thread",
        )

        service._runs.tasks[second["id"]] = asyncio.current_task()
        with pytest.raises(ValueError, match="正在运行"):
            await service.delete_thread(thread_id=second["id"])
        service._runs.tasks.pop(second["id"])
        assert service.store.load_manifest(second["id"])["id"] == second["id"]

        chat_snapshot = await service.delete_thread(thread_id=second["id"])

        assert [thread["id"] for thread in chat_snapshot["threads"]] == [first["id"]]
        assert chat_snapshot["activeThreadId"] == first["id"]
        assert service.runtime.current_thread_id == first["id"]
        with pytest.raises(FileNotFoundError):
            service.store.load_manifest(second["id"])

        adapter = FakeAdapter(service.store)
        service._adapter_instance = adapter
        selected = tmp_path / "delete-productivity"
        selected.mkdir()
        productivity = await service.create_thread(
            space="productivity",
            project_id_value="",
            project_path=str(selected),
        )

        productivity_snapshot = await service.delete_thread(thread_id=productivity["id"])

        assert adapter.closed == [productivity["id"]]
        assert productivity["id"] not in {
            thread["id"] for thread in productivity_snapshot["threads"]
        }
        with pytest.raises(FileNotFoundError):
            service.store.load_manifest(productivity["id"])

    asyncio.run(scenario())


def test_usage_report_sums_recent_conversations_by_where_their_calls_ran(
    tmp_path: Path, monkeypatch,
) -> None:
    from datetime import datetime

    from cleo.i18n import tr

    async def scenario() -> None:
        service = _service(tmp_path)
        store = service.store
        store.create_session(session_id="task", space="productivity", project="demo",
                             provider="codex", owner_type="user")
        store.append_events(session_id="task", space="productivity", project="demo", events=[
            {"type": "user_message", "actor": "user", "content": "Fix the build"},
            {"type": "status", "actor": "codex", "data": {"payload": {
                "threadId": "native", "tokenUsage": {"total": {
                    "totalTokens": 120, "inputTokens": 100, "outputTokens": 20}}}}},
        ])
        # A chat conversation without a connection snapshot runs on the active profile: an API.
        store.create_session(session_id="chat", space="non_productivity", project="general",
                             provider="cleo", owner_type="user")
        store.append_events(session_id="chat", space="non_productivity", project="general",
                            events=[{"type": "assistant_message", "actor": "assistant", "message": {
                                "type": "ai", "data": {"id": "reply", "usage_metadata": {
                                    "input_tokens": 30, "output_tokens": 5, "total_tokens": 35}}}}])
        report = await service.load_usage_report(days=7)
        today = report["days"][-1]
        assert report["range"] == 7 and len(report["days"]) == 7
        assert today["date"] == datetime.now().astimezone().date().isoformat()
        assert today["tokens"] == {"codex": 120, "claude": 0, "api": 35, "other": 0}
        assert report["totals"] == {"tokens": 155, "referenceUsd": None, "tasks": 2}
        assert [(task["threadId"], task["title"], task["project"], task["source"])
                for task in report["tasks"]] == [
            ("task", "Fix the build", "demo", "codex"),
            # An untitled conversation is named as the sidebar names it.
            ("chat", tr("presenters.new_chat"), "", "api")]
        # Asking again, over any period, opens no log: nothing was written since.
        monkeypatch.setattr("cleo.runtime.usage_report._read_events", None)
        assert (await service.load_usage_report(days=90))["totals"]["tokens"] == 155
        for days in (0, 14, "7", True):
            with pytest.raises(ValueError):
                await service.load_usage_report(days=days)

    asyncio.run(scenario())


def test_harness_usage_lists_the_accounts_windows_and_is_empty_when_unreadable(
    tmp_path: Path,
) -> None:
    from cleo.runtime.usage import RateLimitWindowUsage

    async def scenario() -> None:
        service = _service(tmp_path)
        calls: list[str] = []

        async def account_usage(provider: str):
            calls.append(provider)
            if provider == "opencode":
                raise NotImplementedError("Provider 'opencode' does not support account usage.")
            if provider == "broken":
                raise RuntimeError("not signed in")
            return (
                RateLimitWindowUsage(used_percent=42, window_minutes=300, resets_at=1_800_000_000),
                RateLimitWindowUsage(used_percent=11, window_minutes=10_080, scope="Opus"),
            )

        service._adapter_instance = SimpleNamespace(account_usage=account_usage, aclose=_async_none)
        expected = {"windows": [
            {"minutes": 300, "percent": 42, "resetsAt": 1_800_000_000, "scope": None},
            {"minutes": 10_080, "percent": 11, "resetsAt": None, "scope": "Opus"},
        ]}
        assert await service.get_harness_usage(provider="codex") == expected
        # A reading is reused for a minute; opening the panel twice asks the harness once.
        assert await service.get_harness_usage(provider="codex") == expected
        assert calls == ["codex"]
        # A harness without such a reading, or one that failed to answer, shows nothing.
        assert await service.get_harness_usage(provider="opencode") == {"windows": []}
        assert await service.get_harness_usage(provider="broken") == {"windows": []}
        # A failure is not remembered: the next opening asks again.
        assert await service.get_harness_usage(provider="broken") == {"windows": []}
        assert calls == ["codex", "opencode", "broken", "broken"]

    asyncio.run(scenario())


def test_runtime_catalog_and_profile_selection_use_configured_models(tmp_path: Path) -> None:
    async def scenario() -> None:
        service = _service(tmp_path)
        service._adapter_instance = FakeAdapter(service.store)

        catalog = await service.get_runtime_catalog()
        assert [profile["id"] for profile in catalog["nonProductivityProfiles"]] == [
            "primary",
            "secondary",
        ]
        from cleo.desktop.runtime_permissions import permission_choices

        # Every enabled harness, built-ins included, as the adapter registers them.
        assert catalog["productivityProviders"][0] == {
            "id": "codex",
            "type": "codex_sdk",
            "defaultModel": "gpt-test",
            "modelSource": "dynamic",
            "defaultPermissions": {"access": "workspace-write", "approval": "auto_review"},
            # Drafts pick a preset before the session exists, so the catalog lists them.
            "permissionOptions": permission_choices("codex_sdk"),
        }
        assert {"claude", "opencode"} <= {
            provider["id"] for provider in catalog["productivityProviders"]}

        models = await service.get_productivity_models(provider="codex")
        assert models["source"] == "sdk"
        assert models["models"][0]["id"] == "gpt-test"

        thread = await service.create_thread(
            space="chat",
            project_id_value="chat:general",
            profile_id="secondary",
        )
        assert thread["runtime"]["profileId"] == "secondary"
        assert thread["runtime"]["model"] == "chat-secondary"

        service._chat.agents[thread["id"]] = object()
        service._chat.restored.add(thread["id"])
        runtime = await service.update_runtime(
            thread_id=thread["id"],
            update={"profileId": "primary"},
        )
        assert runtime["profileId"] == "primary"
        assert thread["id"] not in service._chat.agents
        assert thread["id"] not in service._chat.restored

    asyncio.run(scenario())


def test_static_acp_models_probe_configured_harness_connection(tmp_path: Path) -> None:
    async def scenario() -> None:
        service = _service(tmp_path)
        checked: list[str] = []

        class Control:
            async def list_models(self, project_path: str):
                checked.append(project_path)
                return ()

        class Adapter(FakeAdapter):
            @property
            def providers(self):
                return ("static-acp",)

            def provider_control(self, provider: str):
                assert provider == "static-acp"
                return Control()

        service.settings.productivity = SimpleNamespace(
            default_provider="static-acp",
            providers={
                "static-acp": SimpleNamespace(
                    enabled=True,
                    type="acp",
                    model=None,
                    models=[],
                    options=SimpleNamespace(model_config_id=None),
                )
            },
            provider=lambda name: service.settings.productivity.providers[name],
        )
        service._adapter_instance = Adapter(service.store)
        selected = tmp_path / "acp-project"
        selected.mkdir()

        models = await service.get_productivity_models(
            provider="static-acp",
            project_path=str(selected),
        )

        assert models["source"] == "config"
        assert models["models"][0] == {
            "id": "default",
            "label": "Harness default",
            "description": "Model selection is managed by the ACP harness",
            "isDefault": True,
            "defaultEffort": None,
            "supportedEfforts": [],
        }
        assert checked == [str(selected)]

    asyncio.run(scenario())


def test_claude_models_expose_sdk_effort_levels(tmp_path: Path) -> None:
    async def scenario() -> None:
        service = _service(tmp_path)

        class Adapter(FakeAdapter):
            @property
            def providers(self):
                return ("claude",)

            def provider_control(self, provider):
                assert provider == "claude"
                return self

            async def list_models(self, project_path):
                assert project_path == str(service.settings.active_directory_profile.root_path)
                return tuple(
                    HarnessModel(
                        id=identifier, display_name=identifier, description="Live SDK model",
                        is_default=index == 0, default_effort="high",
                        supported_efforts=("low", "medium", "high", "xhigh", "max"),
                    )
                    for index, identifier in enumerate(("claude-opus-test", "claude-sonnet-test"))
                )

        service.settings.productivity = SimpleNamespace(
            default_provider="claude",
            providers={
                "claude": SimpleNamespace(
                    enabled=True,
                    type="claude_sdk",
                    model="claude-opus-test",
                    models=["claude-sonnet-test"],
                    options=SimpleNamespace(permission_mode="acceptEdits"),
                )
            },
            provider=lambda name: service.settings.productivity.providers[name],
        )
        service._adapter_instance = Adapter(service.store)

        models = await service.get_productivity_models(provider="claude")

        assert models["source"] == "sdk"
        assert [model["id"] for model in models["models"]] == [
            "claude-opus-test",
            "claude-sonnet-test",
        ]
        assert models["models"][0]["defaultEffort"] == "high"
        assert models["models"][0]["supportedEfforts"] == [
            "low",
            "medium",
            "high",
            "xhigh",
            "max",
        ]

    asyncio.run(scenario())


def test_memory_review_details_return_current_redacted_compact_events(tmp_path: Path) -> None:
    async def scenario() -> None:
        service = _service(tmp_path)
        service.store.create_session(
            session_id="session-details",
            space="productivity",
            project="workspace",
            provider="codex",
            owner_type="user",
        )
        service.store.append_events(
            space="productivity",
            project="workspace",
            session_id="session-details",
            events=[
                {
                    "id": "event-question",
                    "type": "user_message",
                    "actor": "user",
                    "content": "Remember this decision",
                },
                {
                    "id": "event-answer",
                    "type": "assistant_message",
                    "actor": "agent",
                    "content": "Decision captured",
                },
            ],
        )
        service.store.refresh_compact("session-details")

        details = await service.get_memory_review_details(
            space="productivity",
            project="workspace",
            session_id="session-details",
        )

        assert details["source_version"] == 1
        assert details["event_count"] == 3
        assert [(event["type"], event["content"]) for event in details["events"]] == [
            ("human", "Remember this decision"),
            ("ai", "Decision captured"),
        ]
        assert [event["type"] for event in details["omitted_events"]] == [
            "session_created"
        ]

    asyncio.run(scenario())


@pytest.mark.parametrize("space", ["productivity", "non_productivity"])
def test_memory_refresh_reads_new_revisions_without_loading_threads(tmp_path, monkeypatch, space):
    service = _service(tmp_path)
    service.runtime.current_thread_id = "keep-current-task"
    state_path = memory_state_path(service.settings.MEMORY_DIR, space)

    def unexpected_workspace_read():
        raise AssertionError("Memory refresh must not enumerate conversations")

    monkeypatch.setattr(service.store, "list_sessions", unexpected_workspace_read)
    touch_session_source(space=space, project="workspace", session_id="source",
                         source_hash="first", last_event_seq=1, path=state_path)
    first = asyncio.run(service.load_memory())
    assert set(first) == {"memories", "memoryOverview"}
    assert first["memoryOverview"]["review_sources"][0]["status"] == "pending"
    mark_consolidation_skipped(space, "workspace", "source", "first", reason="skip once",
                               review_result={"decision": "skip"}, path=state_path)
    assert asyncio.run(service.load_memory())["memoryOverview"]["review_sources"] == []
    touch_session_source(space=space, project="workspace", session_id="source",
                         source_hash="second", last_event_seq=2, path=state_path)
    updated = asyncio.run(service.load_memory())
    assert updated["memoryOverview"]["review_sources"][0]["source_version"] == 2
    assert service.runtime.current_thread_id == "keep-current-task"


def test_memory_refresh_labels_sources_with_saved_titles(tmp_path):
    service = _service(tmp_path)
    service.store.create_session(session_id="source-with-title", space="productivity",
                                 project="workspace", provider="codex", owner_type="user")
    service.store.update_manifest("source-with-title", title="检查页面布局")
    service.runtime.current_thread_id = "another-task"
    touch_session_source(space="productivity", project="workspace", session_id="source-with-title",
                         source_hash="updated", last_event_seq=1,
                         path=memory_state_path(service.settings.MEMORY_DIR, "productivity"))
    memory = asyncio.run(service.load_memory())
    source = next(item for item in memory["memoryOverview"]["review_sources"]
                  if item["session_id"] == "source-with-title")
    assert source["title"] == "检查页面布局"
    assert service.runtime.current_thread_id == "another-task"


def test_review_memory_source_can_skip_pending_revision(tmp_path: Path) -> None:
    async def scenario() -> None:
        service = _service(tmp_path)
        state_path = memory_state_path(service.settings.MEMORY_DIR, "productivity")
        touch_session_source(
            space="productivity",
            project="workspace",
            session_id="session-review",
            source_hash="hash-review",
            last_event_seq=4,
            path=state_path,
        )

        snapshot = await service.review_memory_source(
            space="productivity",
            project="workspace",
            session_id="session-review",
            action="skip",
        )

        source = get_session_source(
            "productivity",
            "workspace",
            "session-review",
            path=state_path,
        )
        assert source is not None
        assert source["status"] == "skipped"
        assert source["processing_decision"] == "skipped"
        assert snapshot["memoryOverview"]["review_sources"] == []

    asyncio.run(scenario())


def test_memory_review_bounds_tool_output_and_preserves_raw_reference(tmp_path: Path) -> None:
    import json

    from cleo.memory.sources import MemorySources

    async def scenario() -> None:
        service = _service(tmp_path)
        service.store.create_session(
            session_id="full-tool", space="productivity", project="workspace",
            provider="codex", owner_type="user",
        )
        body = "complete output line\n" * 1000
        service.store.append_event(
            session_id="full-tool", space="productivity", project="workspace",
            event_type="tool_result", actor="tool", content=body,
        )
        service.store.refresh_compact("full-tool")
        details = await service.get_memory_review_details(
            session_id="full-tool", space="productivity", project="workspace",
        )
        tool = next(e for e in details["events"] if e["type"] == "tool_result")
        excerpt = tool["content"]["content"]
        assert len(excerpt) < len(body) // 2
        assert "omitted content" in excerpt
        source_path = Path(tool["metadata"]["source_path"])
        raw = MemorySources(service.settings.MEMORY_DIR).read_memory_source(
            "cleo", source_path.relative_to(service.settings.MEMORY_DIR).as_posix(),
            max_bytes=65536,
        )
        original = next(json.loads(line) for line in raw["content"].splitlines()
                        if json.loads(line)["id"] == tool["id"])
        assert original["content"] == body
        assert original["id"] in tool["metadata"]["event_ids"]

    asyncio.run(scenario())


def test_memory_review_reads_late_events_without_rewriting_cache_or_queue(tmp_path):
    service = _service(tmp_path)
    from cleo.memory.paths import compact_path

    service.store.create_session(session_id="late-diff", space="productivity", project="workspace",
                                 provider="codex", owner_type="user")
    service.store.append_event(
        session_id="late-diff",
        space="productivity",
        project="workspace",
        event_type="user_message",
        actor="user",
        content="Keep original content",
    )
    service.store.refresh_compact("late-diff")
    cache = compact_path(service.settings.MEMORY_DIR, "productivity", "workspace", "late-diff")
    state = memory_state_path(service.settings.MEMORY_DIR, "productivity")
    before = (cache.read_bytes(), state.read_bytes())
    service.store.append_event(session_id="late-diff", space="productivity", project="workspace",
                              event_type="turn_diff", actor="codex", content="late changes")
    details = asyncio.run(service.get_memory_review_details(
        session_id="late-diff", space="productivity", project="workspace",
    ))
    assert details["event_count"] == 3
    assert any(event["type"] == "turn_diff" for event in details["events"])
    assert (cache.read_bytes(), state.read_bytes()) == before


def test_review_memory_source_can_run_dream_agent(tmp_path: Path) -> None:
    async def scenario() -> None:
        service = _service(tmp_path)
        state_path = memory_state_path(service.settings.MEMORY_DIR, "productivity")
        touch_session_source(
            space="productivity",
            project="workspace",
            session_id="session-confirm",
            source_hash="hash-confirm",
            last_event_seq=7,
            path=state_path,
        )
        calls = []

        class FakeDreamAgent:
            async def invoke(self, **kwargs):
                calls.append(kwargs)
                reason = "Test DreamAgent completed the review."
                mark_consolidation_skipped(
                    "productivity",
                    "workspace",
                    "session-confirm",
                    "hash-confirm",
                    reason=reason,
                    review_result={"provider": "test", "decision": "skip"},
                    path=state_path,
                )

        service._dream_agent_factory = FakeDreamAgent
        snapshot = await service.review_memory_source(
            space="productivity",
            project="workspace",
            session_id="session-confirm",
            action="consolidate",
        )

        assert calls == [
            {
                "space": "productivity",
                "project": "workspace",
                "session_id": "session-confirm",
                "force": True,
            }
        ]
        assert snapshot["memoryOverview"]["review_sources"] == []

    asyncio.run(scenario())


def test_review_memory_source_constructs_dream_agent_off_the_event_loop(tmp_path: Path) -> None:
    async def scenario() -> None:
        service = _service(tmp_path)
        state_path = memory_state_path(service.settings.MEMORY_DIR, "productivity")
        touch_session_source(
            space="productivity",
            project="workspace",
            session_id="session-slow-constructor",
            source_hash="hash-slow-constructor",
            last_event_seq=3,
            path=state_path,
        )
        constructor_started = Event()
        release_constructor = Event()

        class FakeDreamAgent:
            async def invoke(self, **_kwargs):
                reason = "Test DreamAgent completed the review."
                mark_consolidation_skipped(
                    "productivity",
                    "workspace",
                    "session-slow-constructor",
                    "hash-slow-constructor",
                    reason=reason,
                    review_result={"provider": "test", "decision": "skip"},
                    path=state_path,
                )

        def slow_factory():
            constructor_started.set()
            release_constructor.wait(timeout=1)
            return FakeDreamAgent()

        service._dream_agent_factory = slow_factory
        safety_release = Timer(1, release_constructor.set)
        safety_release.start()
        review_task = asyncio.create_task(
            service.review_memory_source(
                space="productivity",
                project="workspace",
                session_id="session-slow-constructor",
                action="consolidate",
            )
        )
        async with asyncio.timeout(5):
            while not constructor_started.is_set():
                if review_task.done():
                    await review_task
                await asyncio.sleep(0)

        released_before_observation = release_constructor.is_set()
        source = get_session_source(
            "productivity",
            "workspace",
            "session-slow-constructor",
            path=state_path,
        )
        release_constructor.set()
        safety_release.cancel()
        await review_task

        assert not released_before_observation
        assert source is not None
        assert source["status"] == "running"
        assert source["processing_phase"] == "initializing"

    asyncio.run(scenario())


def test_review_memory_source_records_constructor_failures(tmp_path: Path) -> None:
    async def scenario() -> None:
        service = _service(tmp_path)
        state_path = memory_state_path(service.settings.MEMORY_DIR, "productivity")
        touch_session_source(
            space="productivity",
            project="workspace",
            session_id="session-constructor-failure",
            source_hash="hash-constructor-failure",
            last_event_seq=2,
            path=state_path,
        )

        def failing_factory():
            raise RuntimeError("DreamAgent import failed")

        service._dream_agent_factory = failing_factory
        with pytest.raises(RuntimeError, match="DreamAgent import failed"):
            await service.review_memory_source(
                space="productivity",
                project="workspace",
                session_id="session-constructor-failure",
                action="consolidate",
            )

        source = get_session_source(
            "productivity",
            "workspace",
            "session-constructor-failure",
            path=state_path,
        )
        assert source is not None
        assert source["status"] == "failed"
        assert source["processing_phase"] == "initializing"
        assert source["failure_count"] == 1
        assert source["last_error"] == "DreamAgent import failed"

    asyncio.run(scenario())
def test_unreported_usage_remains_unknown_and_reported_zero_is_preserved():
    from cleo.runtime.usage import ContextWindowUsage

    expected = {"used": None, "limit": 100000, "input": None, "output": None}
    assert usage_view(ContextWindowUsage(window_tokens=100000)) == expected
    assert usage_from_events([], 100000) == expected
    events = [{"data": {"tokenUsage": {
        "total": {"totalTokens": 50}, "last": {"inputTokens": 40, "outputTokens": 10},
    }}}, {"data": {"tokenUsage": {
        "total": {"totalTokens": 0}, "last": {"inputTokens": 0, "outputTokens": 0},
    }}}]
    assert usage_from_events(events, 100000) == {
        "used": 0, "limit": 100000, "input": 0, "output": 0,
    }


def test_stale_permission_selection_does_not_apply_to_new_harness(tmp_path):
    async def scenario():
        service, adapter = _permission_service(tmp_path)
        with pytest.raises(ValueError, match="运行后端已切换"):
            await service.update_runtime(thread_id="permissions", update={
                "approval": "user", "permissionProvider": "previous-provider",
            })
        assert adapter.updated_with is None
    asyncio.run(scenario())


def test_chat_rewind_rebuilds_the_agent_without_later_messages(tmp_path):
    service = _service(tmp_path)
    service.store.create_session(session_id="chat", space="non_productivity", project="general",
                                 provider="cleo", owner_type="user")
    events = []
    for turn, question, reply in (("a", "one", "r1"), ("b", "two", "r2")):
        events.append({"id": turn, "type": "user_message", "actor": "user", "content": question,
                       "message": {"type": "human", "data": {"content": question, "id": turn}}})
        events.append({"id": f"{turn}:ai", "type": "ai", "actor": "cleo", "content": reply,
                       "message": {"type": "ai", "data": {"content": reply, "id": f"{turn}:ai"}}})
    service.store.append_events(session_id="chat", space="non_productivity", project="general",
                                events=events)
    service._chat.agents["chat"] = object()
    service._chat.restored.add("chat")
    before = asyncio.run(service.load_thread(thread_id="chat"))
    assert before["editableTurnIds"] == ["a", "b"]
    thread = asyncio.run(service.rewind_thread(thread_id="chat", item_id="b"))
    assert "chat" not in service._chat.agents and "chat" not in service._chat.restored
    assert [message.content for message in service.store.load_langchain_messages("chat")] == [
        "one", "r1"]
    assert [item["content"] for item in thread["items"]] == ["one", "r1"]
    assert thread["editableTurnIds"] == ["a"]


def test_productivity_rewind_passes_prompts_and_native_turn_then_hides_them(tmp_path):
    service = _service(tmp_path)
    service.store.create_session(
        session_id="task", space="productivity", project="workspace", provider="codex",
        owner_type="user", cwd=str(tmp_path / "workspace"),
    )
    service.store.append_events(session_id="task", space="productivity", project="workspace",
                                events=[
        {"id": "t1", "type": "user_message", "actor": "agent", "content": "first"},
        {"type": "session_completed", "actor": "system",
         "data": {"turn_id": "t1", "native_turn_id": "native-1"}},
        {"id": "t2", "type": "user_message", "actor": "agent", "content": "second"},
        {"id": "t3", "type": "user_message", "actor": "agent", "content": "steered",
         "data": {"steer_ids": ["s"]}},
    ])
    calls = []

    class Adapter(FakeAdapter):
        async def rewind(self, session_id, **kwargs):
            calls.append((session_id, kwargs))

    service._adapter_instance = Adapter(service.store)
    service._ensure_productivity_session = AsyncMock()
    thread = asyncio.run(service.rewind_thread(thread_id="task", item_id="t1"))
    assert calls == [("task", {"prompt": "first", "later": ["second", "steered"],
                               "native_turn_id": "native-1"})]
    assert thread["items"] == [] and thread["editableTurnIds"] == []
    with pytest.raises(ValueError):
        asyncio.run(service.rewind_thread(thread_id="task", item_id="t2"))


def test_rewind_refuses_running_steered_and_unsupported_tasks(tmp_path):
    service = _service(tmp_path)
    service.store.create_session(
        session_id="task", space="productivity", project="workspace", provider="codex",
        owner_type="user", cwd=str(tmp_path / "workspace"),
    )
    service.store.append_events(session_id="task", space="productivity", project="workspace",
                                events=[
        {"id": "t1", "type": "user_message", "actor": "agent", "content": "first"},
        {"id": "t2", "type": "user_message", "actor": "agent", "content": "steered",
         "data": {"steer_ids": ["s"]}},
    ])
    with pytest.raises(ValueError, match="不能编辑"):
        asyncio.run(service.rewind_thread(thread_id="task", item_id="t2"))
    service._runs.tasks["task"] = SimpleNamespace(done=lambda: False)
    with pytest.raises(RuntimeError):
        asyncio.run(service.rewind_thread(thread_id="task", item_id="t1"))
    service._runs.tasks.clear()
    acp = SimpleNamespace(**{**vars(FakeProductivity.providers["codex"]), "type": "acp"})
    service._productivity_provider = lambda _: acp
    with pytest.raises(ValueError, match="不支持"):
        asyncio.run(service.rewind_thread(thread_id="task", item_id="t1"))
    assert asyncio.run(service.load_thread(thread_id="task"))["editableTurnIds"] == []


def test_productivity_attachments_reach_the_agent_as_paths_but_show_as_chips(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    async def scenario() -> None:
        service = _service(tmp_path)
        session_id = "attachments-turn"
        service.store.create_session(
            session_id=session_id, space="productivity", project="workspace",
            provider="codex", owner_type="user", native_session_id="native-attachments",
            cwd=str(tmp_path / "workspace"),
        )
        service._productivity_sessions[session_id] = object()
        monkeypatch.setattr("cleo.desktop.service.create_git_checkpoint", lambda *_args: None)
        monkeypatch.setattr("cleo.desktop.service.read_git_diff", lambda _cwd: None)
        calls: list[dict] = []

        class Adapter(FakeProviderMetadata):
            async def prompt(self, _session_id, prompt, *, on_event, **options):
                calls.append({"prompt": prompt, **options})
                return SimpleNamespace(response="done", status="completed", error=None)

        service._adapter_instance = Adapter()
        shot = tmp_path / "shot.png"
        sent = [{"name": "shot.png", "path": str(shot), "mimeType": "image/png", "size": 4,
                 "thumbnail": "data:image/png;base64,AA", "base64": "ZmlsZQ=="}]
        await service._stream_productivity(
            service.store.load_manifest(session_id), "what is in this image?", sent, AsyncMock(),
        )

        assert calls[0]["prompt"] == f"what is in this image?\n\nAttached local files:\n- {shot}"
        assert calls[0]["display_prompt"] == "what is in this image?"
        assert calls[0]["attachments"] == [
            {"name": "shot.png", "path": str(shot), "mimeType": "image/png", "size": 4,
             "thumbnail": "data:image/png;base64,AA"},
        ]

    asyncio.run(scenario())


def test_move_thread_moves_general_chat_into_project_and_keeps_history(tmp_path: Path) -> None:
    async def scenario() -> None:
        service = _service(tmp_path)
        desktop = tmp_path / "desktop"
        desktop.mkdir()
        service.runtime.register_project("non_productivity", "desktop", str(desktop))
        thread = await service.create_thread(space="chat", project_id_value="chat:general")
        service.store.append_event(
            space="non_productivity", project="general", session_id=thread["id"],
            event_type="user_message", actor="user", content="Move me into desktop",
        )
        service.store.update_manifest(thread["id"], title="Desktop plans")
        before = service.store.read_events(thread["id"])

        service._runs.tasks[thread["id"]] = asyncio.current_task()
        with pytest.raises(ValueError, match="正在运行"):
            await service.move_thread(thread_id=thread["id"], project_id_value="chat:desktop")
        service._runs.tasks.pop(thread["id"])
        with pytest.raises(ValueError, match="同一空间"):
            await service.move_thread(
                thread_id=thread["id"], project_id_value="productivity:desktop",
            )
        with pytest.raises(ValueError, match="不可用"):
            await service.move_thread(thread_id=thread["id"], project_id_value="chat:missing")
        assert service.store.load_manifest(thread["id"])["project"] == "general"

        snapshot = await service.move_thread(
            thread_id=thread["id"], project_id_value="chat:desktop",
        )
        manifest = service.store.load_manifest(thread["id"])
        assert manifest["project"] == "desktop" and manifest["title"] == "Desktop plans"
        assert manifest["cwd"] == str(desktop)
        events = service.store.read_events(thread["id"])
        assert [event["id"] for event in events[:-1]] == [event["id"] for event in before]
        assert events[-1]["type"] == "session_project_moved"
        assert {event["project"] for event in events} == {"desktop"}
        assert snapshot["activeThreadId"] == thread["id"]
        assert service.runtime.current_thread_id == thread["id"]
        moved = next(item for item in snapshot["threads"] if item["id"] == thread["id"])
        assert moved["projectId"] == "chat:desktop" and moved["title"] == "Desktop plans"
        # A second service instance (restart) reads the same ownership.
        reloaded = DesktopService(
            settings_model=service.settings,
            store=SessionStore(service.settings.MEMORY_DIR, service.settings.SESSION_INDEX_PATH),
            runtime=FakeRuntime(), adapter=SimpleNamespace(aclose=_async_none),
        )
        reloaded.runtime.register_project("non_productivity", "desktop", str(desktop))
        after = await reloaded.load_workspace()
        assert next(item for item in after["threads"] if item["id"] == thread["id"])[
            "projectId"] == "chat:desktop"

        consolidated = await service.create_thread(space="chat", project_id_value="chat:general")
        service.store.append_event(
            space="non_productivity", project="general", session_id=consolidated["id"],
            event_type="user_message", actor="user", content="Already remembered",
        )
        from cleo.memory.paths import memory_state_path
        from cleo.memory.state import get_session_source, mark_consolidated
        state_path = memory_state_path(service.settings.MEMORY_DIR, "non_productivity")
        service.store.refresh_compact(consolidated["id"])
        source = get_session_source("non_productivity", "general", consolidated["id"],
                                    path=state_path)
        mark_consolidated(
            "non_productivity", "general", consolidated["id"], str(source["source_hash"]),
            durable_memory_count=0, no_durable_memory_reason="nothing durable",
            path=state_path,
        )
        with pytest.raises(ValueError, match="已整理"):
            await service.move_thread(
                thread_id=consolidated["id"], project_id_value="chat:desktop",
            )
        assert service.store.load_manifest(consolidated["id"])["project"] == "general"

    asyncio.run(scenario())


def test_move_thread_rebinds_task_directory_and_releases_resident_session(tmp_path: Path) -> None:
    async def scenario() -> None:
        service = _service(tmp_path)
        adapter = FakeAdapter(service.store)
        service._adapter_instance = adapter
        source = tmp_path / "source"
        source.mkdir()
        target = tmp_path / "target"
        target.mkdir()
        service.runtime.register_project("productivity", "target", str(target))
        task = await service.create_thread(
            space="productivity", project_id_value="", project_path=str(source),
        )
        assert task["id"] in service._productivity_sessions

        # The last turn's Git undo checkpoint belongs to the source repository.
        service.store.update_manifest(task["id"], undo_checkpoint={
            "repo_root": str(source), "before": "0" * 40, "after": "1" * 40,
            "ref": "refs/cleo/undo",
        }, undo_checkpoint_shared=True)
        snapshot = await service.move_thread(
            thread_id=task["id"], project_id_value="productivity:target",
        )
        manifest = service.store.load_manifest(task["id"])
        assert manifest["project"] == "target" and manifest["cwd"] == str(target)
        assert manifest["native_session_id"] == "native-test"
        assert manifest["undo_checkpoint"] is None and not manifest["undo_checkpoint_shared"]
        assert adapter.closed == [task["id"]]
        assert task["id"] not in service._productivity_sessions
        moved = next(item for item in snapshot["threads"] if item["id"] == task["id"])
        assert moved["projectId"] == "productivity:target"
        assert snapshot["activeThreadId"] == task["id"]

        # The development /project move command uses the same path from inside a turn.
        service._productivity_sessions[task["id"]] = SimpleNamespace(id=task["id"])
        events = []

        async def emit(event):
            events.append(event)

        await service.stream_turn(
            thread_id=task["id"], prompt="/project move source", attachments=[], emit=emit,
        )
        manifest = service.store.load_manifest(task["id"])
        assert manifest["project"] == "source" and manifest["cwd"] == str(source.resolve())
        assert adapter.closed == [task["id"], task["id"]]
        assert any(event["type"] == "refresh" and event["activeThreadId"] == task["id"]
                   for event in events)
        assert any((event.get("item") or {}).get("type") == "notice"
                   and str(source.resolve()) in event["item"]["detail"] for event in events)

        # A task handed off between harnesses carries a project-scoped context snapshot.
        handed = task
        service.store.append_event(
            space="productivity", project="source", session_id=handed["id"],
            event_type="provider_event", actor="system",
            data={"provider_event_type": "cleo/harness_switch",
                  "payload": {"version": 1, "context_version": 1, "snapshot_id": "ab" * 32,
                              "provider": "codex", "phase": "prepared"}},
        )
        with pytest.raises(ValueError, match="上下文快照"):
            await service.move_thread(
                thread_id=handed["id"], project_id_value="productivity:target",
            )
        assert service.store.load_manifest(handed["id"])["project"] == "source"

    asyncio.run(scenario())


def test_model_catalog_carries_speeds_only_when_the_harness_reports_them():
    from cleo.harnesses.control import HarnessModel, HarnessServiceTier

    def model(tiers):
        return HarnessModel(id="m", display_name="M", description="", is_default=True,
                            default_effort=None, supported_efforts=(), service_tiers=tiers)

    assert "serviceTiers" not in DesktopService._harness_model(model(None))
    assert DesktopService._harness_model(model(()))["serviceTiers"] == []
    assert DesktopService._harness_model(model((
        HarnessServiceTier("ultrafast", "Ultrafast", "The fastest"),
    )))["serviceTiers"] == [{"id": "ultrafast", "label": "Ultrafast", "description": "The fastest"}]


def test_prepare_thread_and_a_send_share_one_harness_open(tmp_path):
    """Writing a message resumes the harness in the background; the send reuses that open.

    Claude's sessions may be resumed by several processes; Codex's may not (see
    ``tests/desktop/test_native_handoff.py``).
    """
    async def scenario():
        service = _service(tmp_path)
        adapter = FakeAdapter(service.store)
        service._adapter_instance = adapter
        thread = await service.create_thread(
            space="productivity", project_id_value="productivity:workspace",
            project_path=str(tmp_path / "workspace"),
        )
        service.store.update_manifest(thread["id"], native_session_id="native-1",
                                      provider="claude")
        service._productivity_sessions.clear()
        release = asyncio.Event()
        opened = []

        async def resume_session(provider, native_id, **kwargs):
            opened.append(native_id)
            await release.wait()
            if len(opened) == 1:
                raise RuntimeError("harness failed to start")
            return SimpleNamespace(id=thread["id"], provider=provider)

        adapter.resume_session = resume_session
        assert await service.prepare_thread(thread_id=thread["id"]) == {"preparing": True}
        assert await service.prepare_thread(thread_id=thread["id"]) == {"preparing": True}
        manifest = service.store.load_manifest(thread["id"])
        send = asyncio.create_task(service._ensure_productivity_session(manifest))
        for _ in range(20):
            await asyncio.sleep(0)
        assert opened == ["native-1"]
        # A failed background open is reported to the send waiting on it, then not kept.
        release.set()
        with pytest.raises(RuntimeError, match="failed to start"):
            await send
        assert thread["id"] not in service._session_openings
        session = await service._ensure_productivity_session(manifest)
        assert session.id == thread["id"] and opened == ["native-1", "native-1"]
        assert await service.prepare_thread(thread_id=thread["id"]) == {"preparing": True}
        assert len(opened) == 2

    asyncio.run(scenario())


def test_a_draft_prepares_the_session_its_task_is_created_with(tmp_path):
    """A new task's harness opens while its first message is written (#183): the draft asks
    with exactly the arguments creating the task passes, and nothing is created meanwhile."""
    async def scenario():
        service = _service(tmp_path)
        adapter = FakeAdapter(service.store)
        prepared = []

        async def prepare_session(provider, project_path=".", model=None, *, options=None):
            prepared.append({"provider": provider, "project_path": project_path, "model": model,
                             **({"options": options} if options is not None else {})})
            return True

        adapter.prepare_session = prepare_session
        service._adapter_instance = adapter
        folder = tmp_path / "workspace"
        choices = dict(provider="codex", model="gpt-test", effort="high",
                       access="workspace-write", approval="auto_review")
        projects = await service.load_workspace()
        prepared_draft = await service.prepare_draft(
            project_id_value="productivity:workspace", project_path=str(folder), **choices)
        assert prepared_draft == {"preparing": True}
        assert adapter.created_with is None
        assert (await service.load_workspace())["projects"] == projects["projects"]
        await service.create_thread(space="productivity", project_id_value="productivity:workspace",
                                    project_path=str(folder), **choices)
        created = {key: value for key, value in adapter.created_with.items() if key != "project"}
        assert prepared == [created]

    asyncio.run(scenario())


def test_a_general_draft_prepares_in_the_folder_its_task_uses(tmp_path):
    """The general project binds no folder: both open in its managed directory."""
    async def scenario():
        service = _service(tmp_path)
        adapter = FakeAdapter(service.store)
        prepared = []

        async def prepare_session(provider, project_path=".", model=None, *, options=None):
            prepared.append({"provider": provider, "project_path": project_path, "model": model})
            return True

        adapter.prepare_session = prepare_session
        service._adapter_instance = adapter
        await service.prepare_draft(project_id_value="productivity:general", provider="codex")
        await service.create_thread(space="productivity", project_id_value="productivity:general",
                                    provider="codex")
        created = {key: value for key, value in adapter.created_with.items() if key != "project"}
        assert prepared == [created]

    asyncio.run(scenario())


def test_runtime_catalog_does_not_build_the_harness_adapter(tmp_path):
    """The first screen waits on the catalog; building the adapter imported every harness SDK."""
    async def scenario():
        service = _service(tmp_path)
        service._adapter = lambda: pytest.fail("catalog must not build the adapter")
        catalog = await service.get_runtime_catalog()
        assert "codex" in {provider["id"] for provider in catalog["productivityProviders"]}

    asyncio.run(scenario())
