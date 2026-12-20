export type CleoToolGroup = "memory" | "swarm" | "task" | "workflow" | "handoff" | "computer";
export function cleoTool(name: string): string | undefined;
export function cleoToolGroup(name: string): CleoToolGroup | undefined;
export function currentToolName(name: string): string;
