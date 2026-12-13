import type { ExtendedSettings } from "@/features/chat/chat-contract"
import { useCallback, useMemo } from "react"
import { getHybridFamilyForAgent, OPENCODE_SHARED_API_KEY_MAP } from "@/shared/providers/provider-families"
import type { ExternalAgentConfig } from "@/shared/contracts/agents/configuration"

const SHARED_PROVIDER_LABELS: Readonly<Record<string, string>> = {
  openai: "OpenAI",
  anthropic: "Anthropic",
  gemini: "Gemini",
  openrouter: "OpenRouter",
  groq: "Groq",
}

interface ProviderCatalogOptions {
  externalAgents: ExternalAgentConfig[]
  settings: ExtendedSettings
}

export function useProviderCatalog({ externalAgents, settings }: ProviderCatalogOptions) {
  const providerById = useMemo(
    () => new Map(settings.providers.map((p) => [p.provider, p])),
    [settings.providers]
  )

  const getProviderInfo = useCallback(
    (id: string) =>
      providerById.get(id) ?? {
        provider: id,
        hasKey: false,
        keyPreview: "",
        models: [],
      },
    [providerById]
  )

  const sharedOpenCodeProviderNames = useMemo(
    () =>
      OPENCODE_SHARED_API_KEY_MAP.filter((entry) => providerById.get(entry.apiProvider)?.hasKey).map(
        (entry) => SHARED_PROVIDER_LABELS[entry.apiProvider] || entry.apiProvider
      ),
    [providerById]
  )

  const agentByFamilyId = useMemo(() => {
    const map = new Map<string, ExternalAgentConfig>()
    for (const agent of externalAgents) {
      const fam = getHybridFamilyForAgent(agent.id, agent.authDriver)
      if (fam && !map.has(fam.familyId)) map.set(fam.familyId, agent)
    }
    return map
  }, [externalAgents])

  const standaloneAgents = useMemo(() => {
    const linkedIds = new Set(Array.from(agentByFamilyId.values()).map((a) => a.id))
    return externalAgents.filter((a) => !linkedIds.has(a.id))
  }, [agentByFamilyId, externalAgents])

  return { agentByFamilyId, getProviderInfo, standaloneAgents, sharedOpenCodeProviderNames }
}
