import asyncio


def test_swarm_exposes_its_own_tools_and_reports_invalid_tasks_safely(service_factory):
    from cleo.routing.tools import tool_functions

    service, providers = service_factory()
    bound = tool_functions(lambda: "parent", lambda _: service)
    functions = {item.__name__: item for item in bound}
    assert set(functions) == {
        "swarm_runtime_options", "swarm_start", "swarm_status", "swarm_retry", "swarm_cancel",
    }
    result = asyncio.run(functions["swarm_start"]([{
        "id": "worker", "prompt": "confidential", "role": "admin", "agent_id": "spoofed"}]))
    assert result["status"] == "rejected"
    assert {field["field"] for field in result["fields"]} == {"role", "agent_id"}
    assert "confidential" not in str(result) and "spoofed" not in str(result)
    assert not any(provider.prompts for provider in providers)
