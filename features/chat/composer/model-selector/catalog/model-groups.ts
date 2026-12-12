import type { ExternalAgentConfig } from "@/shared/contracts/agents/configuration"
import type { Model } from "@/shared/contracts/models"

export const TAB_PREFERRED_ORDER = [
  "gemini",
  "anthropic",
  "openai",
  "ollama",
  "openrouter",
  "groq",
  "nvidia",
  "huggingface",
]

export interface TabBucket {
  tabId: string
  acpAgent: ExternalAgentConfig | null
  acpModels: Model[]
  apiProvider: string | null
  apiModels: Model[]
  isStandaloneAcp: boolean
}

export interface RenderSection {
  id: string
  title: string | null
  models: Model[]
  acpAgent?: ExternalAgentConfig | null
}
