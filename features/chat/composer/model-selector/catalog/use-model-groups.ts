import { useMemo } from "react"
import {
  formatAcpModelDisplayName,
  getFamilyIdForProvider,
  getHybridFamilyById,
  getHybridFamilyForAgent,
  getProviderDisplayName,
} from "@/shared/providers/provider-families"
import type { AcpConfigOption, ExternalAgentConfig } from "@/shared/contracts/agents/configuration"
import type { GroupedModels, Model, ThinkingLevel } from "@/shared/contracts/models"
import { type ProviderSidebarTab } from "@/features/chat/composer/model-selector/presentation/model-picker-sidebar"
import {
  toThinkingLevel,
  findAcpModelOption,
  findAcpThoughtOption,
} from "@/features/chat/composer/model-selector/selection/thinking-level"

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

export function modelItemKey(model: Pick<Model, "provider" | "model_id">): string {
  return `${model.provider}:${model.model_id}`
}

interface ModelGroupsOptions {
  enabledExternalAgents: ExternalAgentConfig[]
  getBuiltinProviders: () => string[]
  builtinGroupedModels: GroupedModels
  getAgentConfigOptions: (agent: ExternalAgentConfig) => AcpConfigOption[]
  externalAgentLabels: Record<string, string>
  isPinned: (provider: string, modelId: string) => boolean
}

export function useModelGroups({
  enabledExternalAgents,
  getBuiltinProviders,
  builtinGroupedModels,
  getAgentConfigOptions,
  externalAgentLabels,
  isPinned,
}: ModelGroupsOptions) {
  // Combine built-in API models and enabled external ACP agents into unified provider-family tabs
  const { groupedModels, builtinProviders, sidebarTabs, tabBuckets, tabIds } = useMemo(() => {
    const bProviders = getBuiltinProviders()
    const combined: GroupedModels = { ...builtinGroupedModels }
    const buckets = new Map<string, TabBucket>()

    const ensureBucket = (tabId: string, isStandaloneAcp: boolean): TabBucket => {
      const existing = buckets.get(tabId)
      if (existing) return existing
      const created: TabBucket = {
        tabId,
        acpAgent: null,
        acpModels: [],
        apiProvider: isStandaloneAcp ? null : tabId,
        apiModels: [],
        isStandaloneAcp,
      }
      buckets.set(tabId, created)
      return created
    }

    // 1. Add built-in API models
    for (const provider of bProviders) {
      const models = builtinGroupedModels[provider] ?? []
      if (models.length === 0) continue
      const tabId = getFamilyIdForProvider(provider)
      const bucket = ensureBucket(tabId, false)
      bucket.apiProvider = provider
      bucket.apiModels = models
    }

    // 2. Merge enabled external ACP agents into their linked family tab (or own standalone tab)
    for (const agent of enabledExternalAgents) {
      const opts = getAgentConfigOptions(agent)
      const modelOpt = findAcpModelOption(opts)
      const thoughtOpt = findAcpThoughtOption(opts)
      const thoughtLevels = thoughtOpt
        ? thoughtOpt.options
            .map((o) => toThinkingLevel(o.value))
            .filter((lvl): lvl is ThinkingLevel => lvl !== null)
        : []

      let modelsForAgent: Model[]
      if (modelOpt && modelOpt.options.length > 0) {
        modelsForAgent = modelOpt.options.map((opt) => ({
          provider: agent.id,
          model_id: opt.value,
          name: formatAcpModelDisplayName(opt.name, opt.value, agent.id, agent.authDriver),
          reasoning: thoughtLevels.length > 0,
          thinkingLevels: thoughtLevels.length > 0 ? thoughtLevels : undefined,
          capabilities: { input: [], output: [] },
        }))
      } else {
        const fallbackId = agent.defaultModel || "default"
        modelsForAgent = [
          {
            provider: agent.id,
            model_id: fallbackId,
            name: agent.defaultModel || `${agent.name} (Default)`,
            reasoning: thoughtLevels.length > 0,
            thinkingLevels: thoughtLevels.length > 0 ? thoughtLevels : undefined,
            capabilities: { input: [], output: [] },
          },
        ]
      }

      combined[agent.id] = modelsForAgent

      const hybridFamily = getHybridFamilyForAgent(agent.id, agent.authDriver)
      const tabId = hybridFamily ? hybridFamily.familyId : agent.id
      const bucket = ensureBucket(tabId, !hybridFamily)
      bucket.acpAgent = agent
      bucket.acpModels = modelsForAgent
    }

    const sortedBuckets = Array.from(buckets.values()).sort((a, b) => {
      if (a.isStandaloneAcp !== b.isStandaloneAcp) return a.isStandaloneAcp ? 1 : -1
      const ia = TAB_PREFERRED_ORDER.indexOf(a.tabId)
      const ib = TAB_PREFERRED_ORDER.indexOf(b.tabId)
      if (ia !== -1 || ib !== -1) {
        return (ia === -1 ? 99 : ia) - (ib === -1 ? 99 : ib)
      }
      return a.tabId.localeCompare(b.tabId)
    })

    const tabs: ProviderSidebarTab[] = sortedBuckets.map((bucket) => {
      const hybrid = getHybridFamilyById(bucket.tabId)
      const label = hybrid
        ? hybrid.displayName
        : bucket.acpAgent && bucket.isStandaloneAcp
          ? bucket.acpAgent.name
          : getProviderDisplayName(bucket.tabId, externalAgentLabels)
      const acpCount = bucket.acpModels.length
      const apiCount = bucket.apiModels.length
      const acpUnauthenticated = bucket.acpAgent?.authStatus?.status === "unauthenticated"
      // On hybrid tabs (API + ACP), only show the tab-level amber dot if no working API models exist;
      // the ACP section header inside the tab still displays its own inline "Sign in" action.
      const unauthenticated = Boolean(acpUnauthenticated && apiCount === 0)

      let tooltip: string
      if (bucket.acpAgent && apiCount > 0) {
        tooltip = `${label} · ${bucket.acpAgent.name} ACP (${acpCount}) + API (${apiCount})`
      } else if (bucket.acpAgent) {
        tooltip = `${bucket.acpAgent.name} · ACP (${acpCount})`
      } else {
        tooltip = `${label} (${apiCount})`
      }
      if (acpUnauthenticated) {
        tooltip += ` · ${bucket.acpAgent!.name} sign-in required`
      }

      return {
        id: bucket.tabId,
        label,
        logoProvider: bucket.tabId,
        tooltip,
        unauthenticated,
        isStandaloneAcp: bucket.isStandaloneAcp,
      }
    })

    const bucketRecord: Record<string, TabBucket> = {}
    for (const b of sortedBuckets) {
      bucketRecord[b.tabId] = b
    }

    return {
      groupedModels: combined,
      builtinProviders: bProviders,
      sidebarTabs: tabs,
      tabBuckets: bucketRecord,
      tabIds: sortedBuckets.map((b) => b.tabId),
    }
  }, [
    builtinGroupedModels,
    enabledExternalAgents,
    externalAgentLabels,
    getAgentConfigOptions,
    getBuiltinProviders,
  ])

  const allModels = useMemo<Model[]>(() => {
    const out: Model[] = []
    for (const id of tabIds) {
      const b = tabBuckets[id]
      if (!b) continue
      if (b.acpModels.length > 0) out.push(...b.acpModels)
      if (b.apiModels.length > 0) out.push(...b.apiModels)
    }
    return out
  }, [tabBuckets, tabIds])

  const allFavorites = useMemo(
    () =>
      allModels.filter((m) => isPinned(m.provider, m.model_id)).sort((a, b) => a.name.localeCompare(b.name)),
    [allModels, isPinned]
  )
  return { tabIds, tabBuckets, allModels, groupedModels, builtinProviders, allFavorites, sidebarTabs }
}
