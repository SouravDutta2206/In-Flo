import type { ExtendedSettings } from "@/features/chat/chat-contract"

export const ACTIVE_SPACE_STORAGE_KEY = "inflo:active-space"
export { BUILTIN_AGENT_ID } from "@/shared/contracts/agents/configuration"

export const DEFAULT_SETTINGS: ExtendedSettings = {
  providers: [],
  activeModel: "",
  activeProvider: "",
  thinkingLevel: "medium",
  geminiFreeTier: false,
  nvidiaRateLimit: false,
  defaultWorkspace: "",
  approvalPolicy: "ask",
  enabledToolGroups: ["web", "documents", "coding"],
  cacheRetention: "short",
  idleCompactionEnabled: false,
  attachmentReadMode: "auto",
  ollamaBaseUrl: "http://127.0.0.1:11434",
  ollamaNumCtx: 32768,
}
