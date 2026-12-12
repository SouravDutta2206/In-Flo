import type { ExtendedSettings } from "@/features/chat/chat-contract"
import { useMemo } from "react"
import { getHybridFamilyForAgent, OPENCODE_SHARED_API_KEY_MAP } from "@/shared/providers/provider-families"
import type { ExternalAgentConfig } from "@/shared/contracts/agents/configuration"

interface ProviderCatalogOptions {
  externalAgents: ExternalAgentConfig[]
  settings: ExtendedSettings
}

export function useProviderCatalog({ externalAgents, settings }: ProviderCatalogOptions) {
  const getProviderInfo = (id: string) =>
    settings.providers.find((p) => p.provider === id) || {
      provider: id,
      hasKey: false,
      keyPreview: "",
      models: [],
    }

  const sharedOpenCodeProviderNames = useMemo(() => {
    const labels: Record<string, string> = {
      openai: "OpenAI",
      anthropic: "Anthropic",
      gemini: "Gemini",
      openrouter: "OpenRouter",
      groq: "Groq",
    }
    return OPENCODE_SHARED_API_KEY_MAP.filter(
      (entry) => settings.providers.find((p) => p.provider === entry.apiProvider)?.hasKey
    ).map((entry) => labels[entry.apiProvider] || entry.apiProvider)
  }, [settings.providers])

  const agentByFamilyId = useMemo(() => {
    const map = new Map<string, ExternalAgentConfig>()
    for (const agent of externalAgents) {
      const fam = getHybridFamilyForAgent(agent.id, agent.authDriver)
      if (fam && !map.has(fam.familyId)) {
        map.set(fam.familyId, agent)
      }
    }
    return map
  }, [externalAgents])

  const standaloneAgents = useMemo(() => {
    const linkedIds = new Set(Array.from(agentByFamilyId.values()).map((a) => a.id))
    return externalAgents.filter((a) => !linkedIds.has(a.id))
  }, [agentByFamilyId, externalAgents])
  return { agentByFamilyId, getProviderInfo, standaloneAgents, sharedOpenCodeProviderNames }
}
