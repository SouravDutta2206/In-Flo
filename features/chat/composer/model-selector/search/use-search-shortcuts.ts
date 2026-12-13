import React, { useCallback } from "react"
import type { Model } from "@/shared/contracts/models"
import { type ModelPickerTabId } from "@/features/chat/composer/model-selector/presentation/model-picker-sidebar"
import { modelItemKey } from "@/features/chat/composer/model-selector/catalog/use-model-groups"

interface SearchShortcutsOptions {
  tabIds: string[]
  searchTerm: string
  setOpen: React.Dispatch<React.SetStateAction<boolean>>
  setSearchTerm: React.Dispatch<React.SetStateAction<string>>
  setHighlightedKey: React.Dispatch<React.SetStateAction<string | null>>
  selectedTab: string
  visibleModels: Model[]
  handleSelectSidebarTab: (tab: ModelPickerTabId) => void
  handleSelectModel: (model: Model) => void
  showSidebar: boolean
  pickerContentRef: React.RefObject<HTMLDivElement | null>
  activeHighlightedKey: string | null
  scrollRowIntoView: (key: string) => void
}

export function useSearchShortcuts({
  tabIds,
  searchTerm,
  setOpen,
  setSearchTerm,
  setHighlightedKey,
  selectedTab,
  visibleModels,
  handleSelectSidebarTab,
  handleSelectModel,
  showSidebar,
  pickerContentRef,
  activeHighlightedKey,
  scrollRowIntoView,
}: SearchShortcutsOptions) {
  const cycleProviderTab = useCallback(
    (direction: 1 | -1) => {
      const tabs: ModelPickerTabId[] = ["favorites", ...tabIds]
      if (tabs.length === 0) return
      const idx = tabs.indexOf(selectedTab)
      const next = tabs[(idx + direction + tabs.length) % tabs.length]
      setSearchTerm("")
      handleSelectSidebarTab(next)
    },
    [handleSelectSidebarTab, selectedTab, setSearchTerm, tabIds]
  )

  const handleSearchKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.nativeEvent.isComposing) return

    if (e.key === "Escape") {
      e.preventDefault()
      e.stopPropagation()
      setOpen(false)
      return
    }

    if ((e.ctrlKey || e.metaKey) && (e.key === "[" || e.key === "]")) {
      e.preventDefault()
      cycleProviderTab(e.key === "]" ? 1 : -1)
      return
    }

    if (e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey) {
      const digit = Number.parseInt(e.key, 10)
      if (!Number.isNaN(digit) && digit >= 1 && digit <= 9) {
        const target = visibleModels[digit - 1]
        if (target) {
          e.preventDefault()
          handleSelectModel(target)
        }
        return
      }
    }

    if (
      showSidebar &&
      !e.altKey &&
      !e.ctrlKey &&
      !e.metaKey &&
      ((e.key === "ArrowLeft" && !e.shiftKey && searchTerm.length === 0) || (e.key === "Tab" && e.shiftKey))
    ) {
      const sidebar = pickerContentRef.current?.querySelector("[data-model-picker-sidebar]")
      const button =
        sidebar?.querySelector<HTMLButtonElement>('button[aria-pressed="true"]:not(:disabled)') ??
        sidebar?.querySelector<HTMLButtonElement>("button:not(:disabled)")
      if (button) {
        e.preventDefault()
        button.focus()
        return
      }
    }

    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      if (visibleModels.length === 0) return
      e.preventDefault()
      const idx = visibleModels.findIndex((m) => modelItemKey(m) === activeHighlightedKey)
      const delta = e.key === "ArrowDown" ? 1 : -1
      const nextIdx =
        idx < 0
          ? delta === 1
            ? 0
            : visibleModels.length - 1
          : (idx + delta + visibleModels.length) % visibleModels.length
      const nextKey = modelItemKey(visibleModels[nextIdx])
      setHighlightedKey(nextKey)
      scrollRowIntoView(nextKey)
      return
    }

    if (e.key === "Enter" && activeHighlightedKey) {
      const match = visibleModels.find((m) => modelItemKey(m) === activeHighlightedKey)
      if (match) {
        e.preventDefault()
        handleSelectModel(match)
      }
    }
  }

  return { handleSearchKeyDown }
}
