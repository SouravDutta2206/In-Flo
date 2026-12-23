"use client"

import { useState, useEffect, useRef, useCallback } from "react"
import { create } from "zustand"
import type { ExtendedSettings } from "@/features/chat/chat-contract"
import type { ModelsResponse, GroupedModels, Model } from "@/shared/contracts/models"

const STALE_MS = 60_000
const useModelCatalog = create<{ groupedModels: GroupedModels }>(() => ({ groupedModels: {} }))

export function useActiveBuiltinModel(
  provider: string | undefined,
  modelId: string | undefined
): Model | null {
  return useModelCatalog(({ groupedModels }) => {
    if (!provider || !modelId) return null
    const key = normalizeProvider(provider)
    const normalizeId = (id: string) => (key === "gemini" ? id.replace(/^models\//i, "") : id)
    const id = normalizeId(modelId)
    const models = groupedModels[key]
    return (
      models?.find((model) => normalizeId(model.model_id) === id) ??
      models?.find((model) => normalizeId(model.model_id).toLowerCase() === id.toLowerCase()) ??
      null
    )
  })
}

function normalizeProvider(provider: string): string {
  const key = provider.toLowerCase()
  return key === "google" ? "gemini" : key
}

export function useModelFetcher(settings: ExtendedSettings) {
  const [groupedModels, setGroupedModels] = useState<GroupedModels>({})
  const [isLoading, setIsLoading] = useState(false)
  const pending = useRef<AbortController | null>(null)
  const lastFetchRef = useRef<number>(0)

  const providersSig = settings.providers
    .map((p) => `${p.provider}:${p.hasKey}:${p.keyPreview}:${p.models.join(",")}`)
    .join("|")

  const loadAllModels = useCallback(async (forceRefresh = false) => {
    pending.current?.abort()
    const controller = new AbortController()
    pending.current = controller
    setIsLoading(true)
    try {
      const url = forceRefresh ? "/api/models?refresh=1" : "/api/models"
      const response = await fetch(url, { signal: controller.signal })
      if (!response.ok) return
      const data: ModelsResponse = await response.json()
      if (controller.signal.aborted) return
      const fetchedModels = data.data || []

      const grouped: GroupedModels = {}
      for (const model of fetchedModels) {
        const key = normalizeProvider(model.provider)
        if (!grouped[key]) grouped[key] = []
        grouped[key].push({ ...model, provider: key })
      }

      setGroupedModels(grouped)
      useModelCatalog.setState({ groupedModels: grouped })
      lastFetchRef.current = Date.now()
    } catch (error) {
      if (!controller.signal.aborted) console.error("Error fetching models:", error)
    } finally {
      if (pending.current === controller) {
        pending.current = null
        setIsLoading(false)
      }
    }
  }, [])

  const settingsReady =
    settings.providers.length > 0 || Boolean(settings.defaultWorkspace || settings.activeProvider)

  useEffect(() => {
    if (!settingsReady) return
    void loadAllModels()
    return () => {
      pending.current?.abort()
      pending.current = null
    }
  }, [loadAllModels, providersSig, settings.ollamaBaseUrl, settingsReady])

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
