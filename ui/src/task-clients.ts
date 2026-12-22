import { t as tr } from "../electron/i18n.mjs";
import type { ProductivityProviderOption } from "./types";

// Keep custom provider IDs visible. Never infer an account from a display name.
/** The built-in Antigravity client: agy under its own id, not a custom client that borrows the name. */
const isAntigravityAccount = (provider: ProductivityProviderOption) =>
  provider.id === "antigravity" && provider.type === "acp" && provider.client === "agy";

/** The harnesses whose signed-in accounts report plan windows. */
export function usageHarnesses(providers: ProductivityProviderOption[] = []) {
  return [{ provider: "codex", label: "Codex" }, { provider: "claude", label: "Claude" },
    ...(providers.some(isAntigravityAccount) ? [{ provider: "antigravity", label: "Antigravity" }] : [])];
}

export function clientGuide(provider: ProductivityProviderOption) {
  const {type, id} = provider;
  switch (type) {
    case "qwen_sdk": return {label: id === "qwen" ? "Qwen Code" : id, help: tr("taskClients.qwen")};
    case "minimax_sdk": return {label: id === "minimax" ? "MiniMax Code" : id, help: tr("taskClients.minimax")};
    case "opencode_sdk": return {label: id === "glm" ? "GLM · OpenCode" : id, help: tr("taskClients.glm")};
    case "copilot_sdk": return {label: id === "copilot-sdk" ? "Copilot SDK" : id, help: tr("taskClients.copilot")};
    case "codex_sdk": return {label: id, help: tr("taskClients.codex")};
    case "claude_sdk": return {label: id, help: tr("taskClients.claude")};
    case "antigravity_sdk": return {label: id === "antigravity-sdk" ? "Antigravity SDK · API" : id, help: tr("taskClients.agySdk")};
    case "acp":
      switch (provider.client) {
        case "qwen": return {label: id === "qwen" ? "Qwen Code" : id, help: tr("taskClients.qwen")};
        case "mcode": return {label: id === "minimax" ? "MiniMax Code" : id, help: tr("taskClients.minimaxAcp")};
        case "kimi": return {label: id === "kimi" ? "Kimi Code" : id, help: tr("taskClients.kimi")};
        case "agy": return {label: isAntigravityAccount(provider) ? tr("taskClients.agyLabel") : id, help: tr("taskClients.agy")};
        case "gemini": return {label: id, help: tr("taskClients.gemini")};
        case "copilot": return {label: id, help: tr("taskClients.copilotAcp")};
        case "grok": return {label: id, help: tr("taskClients.grok")};
        case "opencode": return {label: id, help: tr("taskClients.opencode")};
      }
  }
  return {label: id, help: tr("taskClients.custom")};
}
