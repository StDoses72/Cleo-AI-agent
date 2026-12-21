import { t as tr } from "../electron/i18n.mjs";
import type { ProductivityProviderOption } from "./types";

// Keep custom provider IDs visible. Never infer an account from a display name.
export function clientGuide(provider: ProductivityProviderOption) {
  const {type, id} = provider;
  switch (type) {
    case "qwen_sdk": return {label: id === "qwen" ? "Qwen Code" : id, help: tr("taskClients.qwen")};
    case "minimax_sdk": return {label: id === "minimax" ? "MiniMax Code" : id, help: tr("taskClients.minimax")};
    case "opencode_sdk": return {label: id === "glm" ? "GLM · OpenCode" : id, help: tr("taskClients.glm")};
    case "copilot_sdk": return {label: id === "copilot-sdk" ? "Copilot SDK" : id, help: tr("taskClients.copilot")};
    case "codex_sdk": return {label: id, help: tr("taskClients.codex")};
    case "claude_sdk": return {label: id, help: tr("taskClients.claude")};
    case "antigravity_sdk": return {label: id, help: tr("taskClients.agySdk")};
    case "acp":
      switch (provider.client) {
        case "kimi": return {label: id === "kimi" ? "Kimi Code" : id, help: tr("taskClients.kimi")};
        case "agy": return {label: id, help: tr("taskClients.agy")};
        case "gemini": return {label: id, help: tr("taskClients.gemini")};
        case "copilot": return {label: id, help: tr("taskClients.copilotAcp")};
        case "grok": return {label: id, help: tr("taskClients.grok")};
        case "opencode": return {label: id, help: tr("taskClients.opencode")};
      }
  }
  return {label: id, help: tr("taskClients.custom")};
}
