"""MCP server entrypoints exposed by Cleo."""

# Stdio launch contract, independent of MCP's negotiated JSON-RPC version.
PROTOCOL_VERSION = "2"
PROTOCOL_ARGS = ("--protocol-version", PROTOCOL_VERSION)
