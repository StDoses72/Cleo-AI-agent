"""Expose the same cross-space reader used by productivity's MCP server."""

from pathlib import Path

from langchain.tools import tool

from cleo.memory.sources import SOURCE_TOOLS, MemorySources


def create_memory_tools(memory_root: str | Path):
    sources = MemorySources(memory_root)
    return [tool(name)(getattr(sources, name)) for name in SOURCE_TOOLS]
