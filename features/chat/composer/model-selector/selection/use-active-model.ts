import type { ExtendedSettings } from "@/features/chat/chat-contract"
import { useMemo } from "react"
import { formatAcpModelDisplayName, getFamilyIdForProvider } from "@/shared/providers/provider-families"
import type { AcpConfigOption, ExternalAgentConfig } from "@/shared/contracts/agents/configuration"
import type { GroupedModels, Model } from "@/shared/contracts/models"
import type { TabBucket } from "@/features/chat/composer/model-selector/catalog/use-model-groups"
import {
  findAcpModelOption,
  findAcpThoughtOption,
} from "@/features/chat/composer/model-selector/selection/thinking-level"

interface ActiveModelOptions {
  settings: ExtendedSettings
  selectedAgentId: string
  activeExternalAgent: ExternalAgentConfig | null
  getAgentConfigOptions: (agent: ExternalAgentConfig) => AcpConfigOption[]
  tabIds: string[]
  tabBuckets: Record<string, TabBucket>
  isExternalSelected: boolean
  agentConfigOverrides: Record<string, string>
  groupedModels: GroupedModels
  builtinProviders: string[]
  getActiveModelProvider: (activeModel?: string) => string | null
}

export function useActiveModel({
  settings,
  selectedAgentId,
  activeExternalAgent,
  getAgentConfigOptions,
  tabIds,
  tabBuckets,
  isExternalSelected,
  agentConfigOverrides,
  groupedModels,
  builtinProviders,
  getActiveModelProvider,
}: ActiveModelOptions) {
  const activeExternalOpts = useMemo(
    () => (activeExternalAgent ? getAgentConfigOptions(activeExternalAgent) : []),
    [activeExternalAgent, getAgentConfigOptions]
  )
  const activeExternalModelOpt = useMemo(() => findAcpModelOption(activeExternalOpts), [activeExternalOpts])
  const activeExternalThoughtOpt = useMemo(
    () => findAcpThoughtOption(activeExternalOpts),
    [activeExternalOpts]
  )

  const selectedProviderKey = isExternalSelected ? selectedAgentId : settings.activeProvider || ""

  const selectedModelId = useMemo(() => {
    if (isExternalSelected && activeExternalAgent) {
      const savedDefault = activeExternalAgent.defaultModel
      const savedDefaultValid = Boolean(
        savedDefault &&
        (!activeExternalModelOpt ||
          activeExternalModelOpt.options.length === 0 ||
          activeExternalModelOpt.options.some((o) => o.value === savedDefault))
      )
      return (
        (activeExternalModelOpt ? agentConfigOverrides[activeExternalModelOpt.id] : undefined) ||
        agentConfigOverrides.model ||
        (savedDefaultValid ? savedDefault : null) ||
        activeExternalModelOpt?.currentValue ||
        savedDefault ||
        "default"
      )
    }
    return settings.activeModel || ""
  }, [
    activeExternalAgent,
    activeExternalModelOpt,
    agentConfigOverrides,
    isExternalSelected,
    settings.activeModel,
  ])

  const selectedModelObj = useMemo<Model | null>(() => {
    if (!selectedModelId) return null
    if (selectedProviderKey && groupedModels[selectedProviderKey]) {
      const exact = groupedModels[selectedProviderKey].find((m) => m.model_id === selectedModelId)
      if (exact) return exact
    }
    if (!isExternalSelected) {
      for (const provider of builtinProviders) {
        const m = groupedModels[provider]?.find((item) => item.model_id === selectedModelId)
        if (m) return m
      }
    }
    return null
  }, [builtinProviders, groupedModels, isExternalSelected, selectedModelId, selectedProviderKey])

  const resolvedProviderLogo = useMemo(() => {
    if (isExternalSelected) return selectedAgentId
    if (settings.activeProvider && groupedModels[settings.activeProvider]) {
      return settings.activeProvider
    }
    const current = getActiveModelProvider(settings.activeModel)
    if (current && groupedModels[current]) return current
    return tabIds[0] || ""
  }, [
    getActiveModelProvider,
    groupedModels,
    isExternalSelected,
    selectedAgentId,
    settings.activeModel,
    settings.activeProvider,
    tabIds,
  ])

  const resolvedTabId = useMemo(() => {
    if (isExternalSelected && activeExternalAgent) {
      const fam = getFamilyIdForProvider(activeExternalAgent.id, activeExternalAgent.authDriver)
      if (tabBuckets[fam]) return fam
    }
    if (settings.activeProvider) {
      const fam = getFamilyIdForProvider(settings.activeProvider)
      if (tabBuckets[fam]) return fam
    }
    const current = getActiveModelProvider(settings.activeModel)
    if (current) {
      const fam = getFamilyIdForProvider(current)
      if (tabBuckets[fam]) return fam
    }
    return tabIds[0] || ""
  }, [
    activeExternalAgent,
    getActiveModelProvider,
    isExternalSelected,
    settings.activeModel,
    settings.activeProvider,
    tabBuckets,
    tabIds,
  ])

  const matchedExternalModelOpt = isExternalSelected
    ? activeExternalModelOpt?.options.find((o) => o.value === selectedModelId)
    : undefined

  const displayName =
    selectedModelObj?.name ||
    (isExternalSelected
      ? (matchedExternalModelOpt
          ? formatAcpModelDisplayName(
              matchedExternalModelOpt.name,
              matchedExternalModelOpt.value,
              activeExternalAgent?.id,
              activeExternalAgent?.authDriver
            )
          : null) || (selectedModelId !== "default" ? selectedModelId : activeExternalAgent?.name)
      : selectedModelId) ||
    "Choose model"
  return {
    selectedModelId,
    selectedModelObj,
    activeExternalThoughtOpt,
    resolvedTabId,
    displayName,
    resolvedProviderLogo,
  }
}
