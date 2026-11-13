"use client"

import { useState, useEffect, useRef, useCallback } from "react"
import type { ExtendedSettings } from "@/context/chat-context"
import type { Model, ModelsResponse, GroupedModels } from "@/types/models"

const STALE_MS = 60_000

export function useModelFetcher(settings: ExtendedSettings) {
  const [groupedModels, setGroupedModels] = useState<GroupedModels>({})
  const [isLoading, setIsLoading] = useState(false)
  const lastFetchRef = useRef<number>(0)

  const providersSig = settings.providers
    .map((p) => `${p.provider}:${p.hasKey}:${p.keyPreview}:${p.models.join(",")}`)
    .join("|")

  const loadAllModels = useCallback(async (forceRefresh = false) => {
    setIsLoading(true)
    try {
      const url = forceRefresh ? "/api/models?refresh=1" : "/api/models"
      const response = await fetch(url)
      if (!response.ok) return
      const data: ModelsResponse = await response.json()
      const fetchedModels = data.data || []

      const grouped: GroupedModels = {}
      for (const model of fetchedModels) {
        const key = model.provider.toLowerCase()
        if (!grouped[key]) grouped[key] = []
        grouped[key].push({ ...model, provider: key })
      }

      setGroupedModels(grouped)
      lastFetchRef.current = Date.now()
    } catch (error) {
      console.error("Error fetching models:", error)
    } finally {
      setIsLoading(false)
    }
  }, [providersSig, settings.ollamaBaseUrl]) // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    void loadAllModels()
  }, [loadAllModels])

  const fetchIfStale = useCallback(async () => {
    const isEmpty = Object.keys(groupedModels).length === 0
    const isStale = Date.now() - lastFetchRef.current > STALE_MS
    if (isEmpty || isStale) {
      await loadAllModels()
    }
  }, [loadAllModels, groupedModels])

  const getProviders = useCallback(() => {
    const preferredOrder = [
      "ollama",
      "gemini",
      "anthropic",
      "openai",
      "groq",
      "nvidia",
      "openrouter",
      "huggingface",
    ]
    const available = Object.keys(groupedModels).filter((p) => groupedModels[p].length > 0)
    return available.sort((a, b) => {
      const ia = preferredOrder.indexOf(a)
      const ib = preferredOrder.indexOf(b)
      return (ia === -1 ? 99 : ia) - (ib === -1 ? 99 : ib)
    })
  }, [groupedModels])

  const getActiveModelProvider = useCallback(
    (activeModel?: string) => {
      if (!activeModel) return null
      for (const [provider, models] of Object.entries(groupedModels)) {
        if (models.some((m) => m.model_id === activeModel)) {
          return provider
        }
      }
      return null
    },
    [groupedModels]
  )

  return {
    groupedModels,
    isLoading,
    getProviders,
    getActiveModelProvider,
    fetchIfStale,
    refetch: loadAllModels,
  }
}
