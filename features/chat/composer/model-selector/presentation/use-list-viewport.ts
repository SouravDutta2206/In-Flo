import React, { useEffect, useMemo, useCallback } from "react"
import type { Model } from "@/shared/contracts/models"
import { modelItemKey } from "@/features/chat/composer/model-selector/catalog/use-model-groups"

interface ListViewportOptions {
  selectedModelObj: Model | null
  searchTerm: string
  open: boolean
  selectedTab: string
  visibleModels: Model[]
  highlightedKey: string | null
  listViewportRef: React.RefObject<HTMLDivElement | null>
  setScrollFade: React.Dispatch<React.SetStateAction<{ top: boolean; bottom: boolean }>>
}

export function useListViewport({
  selectedModelObj,
  searchTerm,
  open,
  selectedTab,
  visibleModels,
  highlightedKey,
  listViewportRef,
  setScrollFade,
}: ListViewportOptions) {
  const activeHighlightedKey = useMemo(() => {
    if (visibleModels.length === 0) return null
    if (highlightedKey && visibleModels.some((m) => modelItemKey(m) === highlightedKey)) {
      return highlightedKey
    }
    if (selectedModelObj && visibleModels.some((m) => modelItemKey(m) === modelItemKey(selectedModelObj))) {
      return modelItemKey(selectedModelObj)
    }
    return modelItemKey(visibleModels[0])
  }, [highlightedKey, selectedModelObj, visibleModels])

  const updateScrollFade = useCallback(() => {
    const el = listViewportRef.current
    if (!el) return
    const top = el.scrollTop > 4
    const bottom = el.scrollTop + el.clientHeight < el.scrollHeight - 4
    setScrollFade((prev) => (prev.top === top && prev.bottom === bottom ? prev : { top, bottom }))
  }, [listViewportRef, setScrollFade])

  useEffect(() => {
    if (!open) return
    const raf = requestAnimationFrame(updateScrollFade)
    return () => cancelAnimationFrame(raf)
  }, [open, visibleModels.length, selectedTab, searchTerm, updateScrollFade])

  const scrollRowIntoView = useCallback(
    (key: string) => {
      const viewport = listViewportRef.current
      if (!viewport) return
      const el = viewport.querySelector<HTMLElement>(`[data-model-row-key="${CSS.escape(key)}"]`)
      el?.scrollIntoView({ block: "nearest" })
    },
    [listViewportRef]
  )
  return { updateScrollFade, activeHighlightedKey, scrollRowIntoView }
}
