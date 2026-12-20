// The table is written by the backend: `python -m cleo.mcp.legacy_names`.
import legacy from "./mcp-legacy-names.json" with { type: "json" };

/** Claude's `mcp__server__tool` in the notation Codex uses, `server.tool`. */
const dotted = name => name.replace(/^mcp__(\w+?)__/, "$1.");
const CURRENT = new Set(Object.values(legacy).map(dotted));
// A name that says what it is on its own (`swarm_start`, `run_swarm`) is Cleo's whatever server it
// was reported under. The table lists the generic ones (`start`, `read`, `call`) with their server.
const BARE = new RegExp(`(?:^|[^a-z])(${Object.keys(legacy).filter(name => !name.includes(".") && !name.startsWith("mcp__")).join("|")})$`);

/** Purpose: Recognise one of Cleo's own MCP tools in a timeline tool name.
 * Input: the name as a harness reported it (`mcp__cleo__swarm_start`, `cleo.swarm_start`,
 * `swarm_start`), or one a conversation was recorded under earlier: from the six servers split by
 * role (`mcp__cleo_swarm__start`), or from before them (`mcp__cleo_memory__run_swarm`, `run_swarm`).
 * Output: today's `server.tool` (`cleo.swarm_start`, `cleo_computer.call`), or undefined for any
 * other tool.
 */
export function cleoTool(name) {
  const now = dotted(currentToolName(name.toLowerCase()));
  if (CURRENT.has(now)) return now;
  const bare = BARE.exec(now)?.[1];
  return bare ? legacy[bare] : undefined;
}

/** Purpose: Say which part of Cleo a tool belongs to.
 * Input: a timeline tool name, as for `cleoTool`. Output: the prefix its tools share on the `cleo`
 * server (`memory`, `swarm`, `task`, `workflow`, `handoff`), `computer` for the computer server, or
 * undefined for any other tool.
 */
export function cleoToolGroup(name) {
  const [server, tool] = cleoTool(name)?.split(".") ?? [];
  return server === "cleo" ? tool.split("_")[0] : server?.slice("cleo_".length);
}

/** Purpose: Show a call recorded under an old name by the name the tool has now, in the same notation. */
export const currentToolName = name => Object.hasOwn(legacy, name) ? legacy[name] : name;
