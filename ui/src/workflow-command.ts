import { t as tr, translator } from "../electron/i18n.mjs";

/** Purpose: The message that runs a workflow in a conversation. `/workflow <id> <task>` starts a
 * saved workflow on a task; `/workflow retry` resumes the conversation's last run. */
export function workflowCommand(prompt: string): { target: string; task: string } | null {
  const match = /^\/workflow\s+(\S+)\s*([\s\S]*)$/.exec(prompt.trim());
  return match ? { target: match[1], task: match[2].trim() } : null;
}

/** The skill that writes a workflow from what the user describes; "Ask AI" starts a conversation with it. */
export const CREATE_WORKFLOW_SKILL = "/create-workflow";

/** What the user asked that skill for: the prompt without the skill's name and without the line
 * the app opens it with, in whichever language that line was written. `null` for any other prompt. */
export function workflowNeeds(prompt: string): string | null {
  if (!prompt.startsWith(CREATE_WORKFLOW_SKILL)) return null;
  const said = prompt.slice(CREATE_WORKFLOW_SKILL.length).trim();
  if (said.startsWith("@examples ")) return displayCommand(prompt);
  const opening = (["zh-CN", "en"] as const).map((language) => translator(language)("workflows.ask_prompt")).find((line) => said.startsWith(line));
  return (opening ? said.slice(opening.length) : said).trim();
}

/** Keep private checklists, provider options and selected session IDs off the timeline. */
export function displayCommand(prompt: string): string {
  if (/^\/workflow\s+@fork\b/.test(prompt)) return tr("experiments.fork");
  const examples = /^\/create-workflow\s+@examples\s+(\S+)\s*([\s\S]*)$/.exec(prompt);
  if (examples) return [tr("experiments.examples", {p0: examples[1].split(",").length}), examples[2]].filter(Boolean).join("\n");
  if (/^\/swarm\s+\{/.test(prompt)) {
    try {
      const plan = JSON.parse(prompt.slice("/swarm".length));
      if (typeof plan.goal === "string" && Object.keys(plan).every(key => ["goal", "provider", "model"].includes(key))) {
        return `/swarm ${plan.goal.trim()}`;
      }
    } catch { /* The host will report malformed plans. Keep the payload out of the timeline. */ }
    return tr("experiments.swarm");
  }
  if (/^\/swarm\s+retry\s/.test(prompt)) return tr("experiments.retry");
  return prompt.replace(/^\/swarm\s+@goal\s+/, "/swarm ");
}
