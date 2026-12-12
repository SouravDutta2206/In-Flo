import { useMemo } from "react"
import { getAcpSubheading, getApiSubheading } from "@/shared/providers/provider-families"
import type { Model } from "@/shared/contracts/models"
import { getProviderDisplayName } from "@/shared/providers/display-name"

import type { TabBucket, RenderSection } from "@/features/chat/composer/model-selector/catalog/model-groups"

import { scoreModelSearch } from "@/features/chat/composer/model-selector/search/score-model-search"

interface ModelSearchOptions {
  externalAgentLabels: Record<string, string>
  tabBuckets: Record<string, TabBucket>
  allModels: Model[]
  isPinned: (provider: string, modelId: string) => boolean
  searchTerm: string
  isSearching: boolean
  allFavorites: Model[]
  selectedTab: string
  freeOnly: boolean
}

export function useModelSearch({
  externalAgentLabels,
  tabBuckets,
  allModels,
  isPinned,
  searchTerm,
  isSearching,
  allFavorites,
  selectedTab,
  freeOnly,
}: ModelSearchOptions) {
  const hasFreeModelsInScope = useMemo(() => {
    const scope = isSearching
      ? allModels
      : selectedTab === "favorites"
        ? allFavorites
        : (() => {
            const b = tabBuckets[selectedTab]
            return b ? [...b.acpModels, ...b.apiModels] : []
          })()
    return scope.some((m) => m.isFree)
  }, [allFavorites, allModels, isSearching, selectedTab, tabBuckets])

  const { sections, visibleModels } = useMemo(() => {
    const applyFree = (list: Model[]) =>
      freeOnly && hasFreeModelsInScope ? list.filter((m) => m.isFree) : list

    const sortPinnedFirst = (list: Model[]) => {
      const pinned = list
        .filter((m) => isPinned(m.provider, m.model_id))
        .sort((a, b) => a.name.localeCompare(b.name))
      const rest = list.filter((m) => !isPinned(m.provider, m.model_id))
      return [...pinned, ...rest]
    }

    if (isSearching) {
      const scored = applyFree(allModels)
        .map((model) => ({
          model,
          score: scoreModelSearch(
            model,
            searchTerm,
            isPinned(model.provider, model.model_id),
            externalAgentLabels
          ),
        }))
        .filter((item) => item.score >= 0)
        .sort((a, b) => b.score - a.score || a.model.name.localeCompare(b.model.name))
        .map((item) => item.model)
      return {
        sections: scored.length > 0 ? [{ id: "search", title: null, models: scored }] : [],
        visibleModels: scored,
      }
    }

    if (selectedTab === "favorites") {
      const favs = applyFree(allFavorites)
      return {
        sections: favs.length > 0 ? [{ id: "favorites", title: null, models: favs }] : [],
        visibleModels: favs,
      }
    }

    const bucket = tabBuckets[selectedTab]
    if (!bucket) {
      return { sections: [] as RenderSection[], visibleModels: [] as Model[] }
    }

    const builtSections: RenderSection[] = []

    // Always place ACP section on top when an enabled ACP agent belongs to this tab
    if (bucket.acpAgent && bucket.acpModels.length > 0) {
      const acpFiltered = sortPinnedFirst(applyFree(bucket.acpModels))
      if (acpFiltered.length > 0) {
        builtSections.push({
          id: `acp:${bucket.acpAgent.id}`,
          title: getAcpSubheading(bucket.acpAgent.id, bucket.acpAgent.name, bucket.acpAgent.authDriver),
          models: acpFiltered,
          acpAgent: bucket.acpAgent,
        })
      }
    }

    // API models section underneath (or split into Favorites + All when API-only)
    if (bucket.apiProvider && bucket.apiModels.length > 0) {
      const apiFiltered = applyFree(bucket.apiModels)
      if (apiFiltered.length > 0) {
        if (bucket.acpAgent) {
          builtSections.push({
            id: `api:${bucket.apiProvider}`,
            title: getApiSubheading(
              bucket.apiProvider,
              getProviderDisplayName(bucket.apiProvider, externalAgentLabels)
            ),
            models: sortPinnedFirst(apiFiltered),
          })
        } else {
          const pinned = apiFiltered
            .filter((m) => isPinned(m.provider, m.model_id))
            .sort((a, b) => a.name.localeCompare(b.name))
          const regular = apiFiltered.filter((m) => !isPinned(m.provider, m.model_id))
          if (pinned.length > 0) {
            builtSections.push({ id: "pinned", title: "Favorites", models: pinned })
          }
          if (regular.length > 0) {
            builtSections.push({
              id: `api:${bucket.apiProvider}`,
              title: pinned.length > 0 ? getApiSubheading(bucket.apiProvider) : null,
              models: regular,
            })
          }
        }
      }
    }

    return {
      sections: builtSections,
      visibleModels: builtSections.flatMap((s) => s.models),
    }
  }, [
    allFavorites,
    allModels,
    externalAgentLabels,
    freeOnly,
    hasFreeModelsInScope,
    isPinned,
    isSearching,
    searchTerm,
    selectedTab,
    tabBuckets,
  ])
  return { hasFreeModelsInScope, visibleModels, sections }
}
