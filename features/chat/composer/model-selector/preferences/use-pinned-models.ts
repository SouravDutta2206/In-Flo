"use client"

import { useState, useEffect, useCallback, useMemo } from "react"

const STORAGE_KEY = "pinnedModels"

/**
 * Hook for managing pinned models with localStorage persistence.
 * Uses provider-aware keys: `${provider}:${model_id}`.
 */
export function usePinnedModels() {
  const [pinnedModels, setPinnedModels] = useState<string[]>([])
  const [mounted, setMounted] = useState(false)

  useEffect(() => {
    setMounted(true)
    const stored = localStorage.getItem(STORAGE_KEY)
    if (stored) {
      try {
        const parsed = JSON.parse(stored)
        if (Array.isArray(parsed)) {
          setPinnedModels(parsed)
        } else {
          console.warn("Invalid pinned models format in localStorage")
          localStorage.removeItem(STORAGE_KEY)
        }
      } catch (error) {
        console.error("Error parsing pinned models from localStorage:", error)
        localStorage.removeItem(STORAGE_KEY)
      }
    }
  }, [])

  useEffect(() => {
    if (mounted) {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(pinnedModels))
    }
  }, [pinnedModels, mounted])

  const pinnedSet = useMemo(() => new Set(pinnedModels), [pinnedModels])

  const togglePin = useCallback((provider: string, modelId: string, e?: React.MouseEvent) => {
    if (e) e.stopPropagation()
    const key = `${provider}:${modelId}`
    setPinnedModels((prev) => (prev.includes(key) ? prev.filter((k) => k !== key) : [...prev, key]))
  }, [])

  const isPinned = useCallback(
    (provider: string, modelId: string) => pinnedSet.has(`${provider}:${modelId}`),
    [pinnedSet]
  )

  return { pinnedModels, mounted, togglePin, isPinned }
}
