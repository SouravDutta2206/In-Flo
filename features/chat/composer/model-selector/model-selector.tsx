"use client"

import { ProviderLogo } from "@/components/branding/provider-logo"
import React, { useState, useEffect, useCallback, useRef } from "react"
import { Brain, RefreshCw, Search, X } from "lucide-react"
import { toast } from "sonner"
import { useChat } from "@/features/chat/use-chat"
import { getHybridFamilyById } from "@/shared/providers/provider-families"
import { useSettingsModalStore } from "@/features/settings/settings-modal-store"
import { cn } from "@/lib/utils"
import { useModelFetcher } from "@/features/chat/composer/model-selector/catalog/use-model-fetcher"
import { usePinnedModels } from "@/features/chat/composer/model-selector/preferences/use-pinned-models"
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip"
import { ComposerControl } from "@/features/chat/composer/actions/composer-control"
import { EffortGlyph } from "@/features/chat/composer/model-selector/presentation/effort-glyph"
import { getProviderDisplayName } from "@/shared/providers/display-name"
import {
  ModelPickerSidebar,
  type ModelPickerTabId,
} from "@/features/chat/composer/model-selector/presentation/model-picker-sidebar"
import { ModelListRow } from "@/features/chat/composer/model-selector/presentation/model-list-row"
import { modelItemKey } from "@/features/chat/composer/model-selector/catalog/model-key"
import { useExternalCatalog } from "@/features/chat/composer/model-selector/catalog/use-external-catalog"
import { useModelGroups } from "@/features/chat/composer/model-selector/catalog/use-model-groups"
import { useActiveModel } from "@/features/chat/composer/model-selector/selection/use-active-model"
import { useEffort } from "@/features/chat/composer/model-selector/selection/use-effort"
import { useModelSearch } from "@/features/chat/composer/model-selector/search/use-model-search"
import { useListViewport } from "@/features/chat/composer/model-selector/presentation/use-list-viewport"
import { useModelSelection } from "@/features/chat/composer/model-selector/selection/use-model-selection"
import { useSearchShortcuts } from "@/features/chat/composer/model-selector/search/use-search-shortcuts"

export function ModelSelector({
  align = "end",
  open: controlledOpen,
  onOpenChange: controlledOnOpenChange,
  initialSearchQuery,
}: {
  align?: "start" | "end"
  open?: boolean
  onOpenChange?: (open: boolean) => void
  initialSearchQuery?: string
} = {}) {
  const {
    activeSpace,
    isEphemeral,
    settings,
    updatePreferences,
    externalAgents,
    refreshExternalAgents,
    selectedAgentId,
    setSelectedAgentId,
    activeAgentConfigOptions,
    agentConfigOverrides,
    setAgentConfigOverride,
  } = useChat((state) => ({
    activeSpace: state.activeSpace,
    isEphemeral: Boolean(state.currentThread?.ephemeral),
    settings: state.settings,
    updatePreferences: state.updatePreferences,
    externalAgents: state.externalAgents,
    refreshExternalAgents: state.refreshExternalAgents,
    selectedAgentId: state.selectedAgentId,
    setSelectedAgentId: state.setSelectedAgentId,
    activeAgentConfigOptions: state.activeAgentConfigOptions,
    agentConfigOverrides: state.agentConfigOverrides,
    setAgentConfigOverride: state.setAgentConfigOverride,
  }))

  const [internalOpen, setInternalOpen] = useState(false)
  const open = controlledOpen ?? internalOpen
  const openRef = useRef(open)
  openRef.current = open
  const setOpen = useCallback<React.Dispatch<React.SetStateAction<boolean>>>(
    (next) => {
      const resolved = typeof next === "function" ? next(openRef.current) : next
      if (controlledOpen === undefined) setInternalOpen(resolved)
      controlledOnOpenChange?.(resolved)
    },
    [controlledOnOpenChange, controlledOpen]
  )
  const [selectedTab, setSelectedTab] = useState<ModelPickerTabId>("")
  const [searchTerm, setSearchTerm] = useState("")
  const [freeOnly, setFreeOnly] = useState(false)
  const [highlightedKey, setHighlightedKey] = useState<string | null>(null)
  const [scrollFade, setScrollFade] = useState({ top: false, bottom: false })
  const [probingExternalId, setProbingExternalId] = useState<string | null>(null)

  const searchInputRef = useRef<HTMLInputElement>(null)
  const listViewportRef = useRef<HTMLDivElement>(null)
  const pickerContentRef = useRef<HTMLDivElement>(null)

  const {
    groupedModels: builtinGroupedModels,
    isLoading,
    getProviders: getBuiltinProviders,
    getActiveModelProvider,
    fetchIfStale,
    refetch,
  } = useModelFetcher(settings)
  const { mounted, isPinned, togglePin } = usePinnedModels()

  const {
    canUseExternalAgents,
    enabledExternalAgents,
    activeExternalAgent,
    getAgentConfigOptions,
    externalAgentLabels,
    isExternalSelected,
  } = useExternalCatalog({
    activeSpace,
    isEphemeral,
    externalAgents,
    selectedAgentId,
    activeAgentConfigOptions,
  })

  const { tabIds, tabBuckets, allModels, groupedModels, builtinProviders, allFavorites, sidebarTabs } =
    useModelGroups({
      enabledExternalAgents,
      getBuiltinProviders,
      builtinGroupedModels,
      getAgentConfigOptions,
      externalAgentLabels,
      isPinned,
    })

  const {
    selectedModelId,
    selectedModelObj,
    activeExternalThoughtOpt,
    resolvedTabId,
    displayName,
    resolvedProviderLogo,
  } = useActiveModel({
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
  })

  const { effortState } = useEffort({
    settings,
    isExternalSelected,
    agentConfigOverrides,
    selectedModelObj,
    activeExternalThoughtOpt,
  })

  const isSearching = searchTerm.trim().length > 0
  const showSidebar = !isSearching && (tabIds.length > 0 || canUseExternalAgents)

  const handleOpenChange = useCallback(
    (nextOpen: boolean) => {
      setOpen(nextOpen)
      if (nextOpen) {
        void fetchIfStale()
        setSearchTerm(initialSearchQuery ?? "")
        const activeIsFav = Boolean(
          selectedModelObj && isPinned(selectedModelObj.provider, selectedModelObj.model_id)
        )
        setSelectedTab(
          isExternalSelected
            ? activeIsFav
              ? "favorites"
              : resolvedTabId
            : allFavorites.length > 0
              ? "favorites"
              : resolvedTabId
        )
        setHighlightedKey(selectedModelObj ? modelItemKey(selectedModelObj) : null)
        requestAnimationFrame(() => {
          searchInputRef.current?.focus({ preventScroll: true })
        })
      }
    },
    [
      allFavorites.length,
      fetchIfStale,
      initialSearchQuery,
      isExternalSelected,
      isPinned,
      resolvedTabId,
      selectedModelObj,
      setOpen,
    ]
  )

  const prevControlledOpenRef = useRef(false)
  useEffect(() => {
    const isNowOpen = Boolean(controlledOpen)
    if (isNowOpen && !prevControlledOpenRef.current) {
      void fetchIfStale()
      setSearchTerm(initialSearchQuery ?? "")
      const activeIsFav = Boolean(
        selectedModelObj && isPinned(selectedModelObj.provider, selectedModelObj.model_id)
      )
      setSelectedTab(
        isExternalSelected
          ? activeIsFav
            ? "favorites"
            : resolvedTabId
          : allFavorites.length > 0
            ? "favorites"
            : resolvedTabId
      )
      setHighlightedKey(selectedModelObj ? modelItemKey(selectedModelObj) : null)
      requestAnimationFrame(() => {
        searchInputRef.current?.focus({ preventScroll: true })
      })
    }
    prevControlledOpenRef.current = isNowOpen
  }, [
    allFavorites.length,
    controlledOpen,
    fetchIfStale,
    initialSearchQuery,
    isExternalSelected,
    isPinned,
    resolvedTabId,
    selectedModelObj,
  ])

  // Global shortcut: Ctrl+Shift+M / Cmd+Shift+M toggles model picker
  useEffect(() => {
    const onGlobalKeyDown = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.shiftKey && !e.altKey && e.key.toLowerCase() === "m") {
        e.preventDefault()
        handleOpenChange(!open)
      }
    }
    window.addEventListener("keydown", onGlobalKeyDown)
    return () => window.removeEventListener("keydown", onGlobalKeyDown)
  }, [handleOpenChange, open])

  // Ensure selectedTab stays valid if providers load/change while open
  useEffect(() => {
    if ((!selectedTab || (selectedTab !== "favorites" && !tabBuckets[selectedTab])) && resolvedTabId) {
      setSelectedTab(allFavorites.length > 0 && !isExternalSelected ? "favorites" : resolvedTabId)
    }
  }, [allFavorites.length, isExternalSelected, resolvedTabId, selectedTab, tabBuckets])

  const { hasFreeModelsInScope, visibleModels, sections } = useModelSearch({
    externalAgentLabels,
    tabBuckets,
    allModels,
    isPinned,
    searchTerm,
    isSearching,
    allFavorites,
    selectedTab,
    freeOnly,
  })

  const { updateScrollFade, activeHighlightedKey, scrollRowIntoView } = useListViewport({
    selectedModelObj,
    searchTerm,
    open,
    selectedTab,
    visibleModels,
    highlightedKey,
    listViewportRef,
    setScrollFade,
  })

  const { handleSelectModel, isRowSelected, handleSelectEffortValue } = useModelSelection({
    settings,
    selectedAgentId,
    enabledExternalAgents,
    getAgentConfigOptions,
    isExternalSelected,
    selectedModelId,
    activeExternalThoughtOpt,
    setOpen,
    setSelectedAgentId,
    refreshExternalAgents,
    updatePreferences,
    setAgentConfigOverride,
  })

  const handleRefresh = useCallback(async () => {
    const bucket = selectedTab !== "favorites" ? tabBuckets[selectedTab] : null
    const targetAgent = bucket?.acpAgent ?? null
    const tasks: Promise<unknown>[] = []

    if (!bucket || bucket.apiProvider) {
      tasks.push(refetch(true))
    }

    if (targetAgent) {
      setProbingExternalId(targetAgent.id)
      tasks.push(
        (async () => {
          try {
            const res = await fetch(`/api/agents/${encodeURIComponent(targetAgent.id)}/probe`, {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ mode: "active" }),
            })
            const data = await res.json().catch(() => ({}))
            await refreshExternalAgents(false)
            if (!res.ok || data.ok === false) {
              toast.error(data.error || `Failed to refresh models for ${targetAgent.name}`)
            } else {
              toast.success(`Refreshed models for ${targetAgent.name}`)
            }
          } finally {
            setProbingExternalId(null)
          }
        })()
      )
    }

    await Promise.all(tasks)
  }, [refetch, refreshExternalAgents, selectedTab, tabBuckets])

  const handleToggleFavorite = useCallback(
    (provider: string, modelId: string, e?: React.MouseEvent) => {
      togglePin(provider, modelId, e)
    },
    [togglePin]
  )

  const handleSelectSidebarTab = useCallback((tab: ModelPickerTabId) => {
    setSelectedTab(tab)
    setHighlightedKey(null)
    if (typeof window !== "undefined" && !window.matchMedia("(pointer: coarse)").matches) {
      requestAnimationFrame(() => searchInputRef.current?.focus({ preventScroll: true }))
    }
  }, [])

  const { handleSearchKeyDown } = useSearchShortcuts({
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
  })

  if (!mounted) return null

  const isRefreshingNow = isLoading || probingExternalId !== null
  const needsAuth = Boolean(
    isExternalSelected && activeExternalAgent?.authStatus?.status === "unauthenticated"
  )

  const activeBucket = selectedTab !== "favorites" ? (tabBuckets[selectedTab] ?? null) : null
  const currentScopeTitle = isSearching
    ? "Search Results"
    : selectedTab === "favorites"
      ? "Favorites"
      : activeBucket
        ? getHybridFamilyById(activeBucket.tabId)?.displayName ||
          (activeBucket.acpAgent && activeBucket.isStandaloneAcp
            ? activeBucket.acpAgent.name
            : getProviderDisplayName(activeBucket.tabId, externalAgentLabels))
        : "Models"

  const triggerTooltip = [
    displayName,
    isExternalSelected && activeExternalAgent ? `${activeExternalAgent.name} (ACP)` : null,
    effortState.supported ? `Thinking: ${effortState.activeLabel}` : null,
    needsAuth ? "Sign-in required" : null,
    "Ctrl+Shift+M",
  ]
    .filter(Boolean)
    .join(" · ")

  return (
    <Popover open={open} onOpenChange={handleOpenChange} modal={false}>
      <TooltipProvider delayDuration={350}>
        <Tooltip>
          <TooltipTrigger asChild>
            <PopoverTrigger asChild>
              <ComposerControl
                data-chat-provider-model-picker="true"
                aria-label={triggerTooltip}
                aria-expanded={open}
                className={cn(
                  "group/model-trigger min-w-0 max-w-[230px] shrink justify-between whitespace-nowrap",
                  open && "bg-accent text-foreground"
                )}
              >
                <span className="flex min-w-0 flex-1 items-center gap-1.5">
                  {resolvedProviderLogo && (
                    <ProviderLogo provider={resolvedProviderLogo} size={16} className="h-4 w-4 shrink-0" />
                  )}
                  <span className="min-w-0 flex-1 truncate text-left">{displayName}</span>
                  {needsAuth && (
                    <span
                      className="h-1.5 w-1.5 shrink-0 rounded-full bg-amber-500"
                      title="Sign-in required"
                    />
                  )}
                  {effortState.glyph && (
                    <span className="flex shrink-0 items-center gap-1 text-muted-foreground group-hover/model-trigger:text-foreground">
                      {effortState.glyph.special ? (
                        <span className="text-xs font-normal">{effortState.glyph.special}</span>
                      ) : (
                        <EffortGlyph count={effortState.glyph.count} filled={effortState.glyph.filled} />
                      )}
                    </span>
                  )}
                </span>
              </ComposerControl>
            </PopoverTrigger>
          </TooltipTrigger>
          <TooltipContent side="top" className="text-xs">
            {triggerTooltip}
          </TooltipContent>
        </Tooltip>
      </TooltipProvider>

      <PopoverContent
        side="top"
        align={align}
        sideOffset={8}
        onOpenAutoFocus={(e) => {
          e.preventDefault()
          searchInputRef.current?.focus({ preventScroll: true })
        }}
        className="w-[min(calc(100vw-2rem),480px)] overflow-hidden rounded-xl border border-border/80 bg-popover p-0 shadow-xl"
      >
        <div
          ref={pickerContentRef}
          data-model-picker-content="true"
          className="flex flex-col overflow-hidden"
        >
          {/* Main split body: Left Icon Rail (w-11) + Right Search & Model List */}
          <div className="flex h-[346px] min-h-0 flex-row overflow-hidden">
            {showSidebar && (
              <ModelPickerSidebar
                selectedTab={selectedTab}
                tabs={sidebarTabs}
                favoriteCount={allFavorites.length}
                onSelectTab={handleSelectSidebarTab}
                onFocusSearch={() => searchInputRef.current?.focus({ preventScroll: true })}
                onManageProviders={() => {
                  setOpen(false)
                  useSettingsModalStore.getState().openSettings("providers")
                }}
              />
            )}

            <div
              className={cn(
                "flex min-h-0 flex-1 flex-col overflow-hidden bg-muted/40",
                showSidebar && "border-l border-border/70"
              )}
            >
              {/* Search Bar + Free & Refresh controls */}
              <div className="shrink-0 px-3 pt-2.5">
                <div className="flex items-center gap-1.5 border-b border-border/70 pb-1.5 transition-colors focus-within:border-ring">
                  <Search aria-hidden="true" className="h-4 w-4 shrink-0 text-muted-foreground/60" />
                  <input
                    ref={searchInputRef}
                    type="text"
                    placeholder="Search models..."
                    value={searchTerm}
                    onChange={(e) => {
                      setSearchTerm(e.target.value)
                      setHighlightedKey(null)
                    }}
                    onKeyDown={handleSearchKeyDown}
                    className="h-6 min-w-0 flex-1 bg-transparent text-sm text-foreground outline-none placeholder:text-muted-foreground/65"
                  />

                  {searchTerm.length > 0 && (
                    <button
                      type="button"
                      onClick={() => {
                        setSearchTerm("")
                        searchInputRef.current?.focus({ preventScroll: true })
                      }}
                      aria-label="Clear search"
                      className="inline-flex h-5 w-5 shrink-0 items-center justify-center rounded text-muted-foreground hover:bg-foreground/10 hover:text-foreground"
                    >
                      <X className="h-3.5 w-3.5" />
                    </button>
                  )}

                  {hasFreeModelsInScope && (
                    <button
                      type="button"
                      onClick={() => setFreeOnly((prev) => !prev)}
                      aria-pressed={freeOnly}
                      title="Show only free ($0) models"
                      className={cn(
                        "h-6 shrink-0 rounded-md border px-2 text-2xs font-medium transition-colors",
                        freeOnly
                          ? "border-emerald-500/40 bg-emerald-500/15 text-emerald-600 dark:text-emerald-400"
                          : "border-transparent text-muted-foreground hover:bg-foreground/[0.08] hover:text-foreground"
                      )}
                    >
                      Free
                    </button>
                  )}

                  <button
                    type="button"
                    onClick={() => void handleRefresh()}
                    disabled={isRefreshingNow}
                    title={
                      activeBucket?.acpAgent
                        ? "Refresh API models & probe ACP agent"
                        : "Refresh models & metadata"
                    }
                    aria-label="Refresh models"
                    className="inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-foreground/[0.08] hover:text-foreground disabled:opacity-50"
                  >
                    <RefreshCw className={cn("h-3.5 w-3.5", isRefreshingNow && "animate-spin")} />
                  </button>
                </div>
              </div>

              {/* Compact active tab header & count */}
              <div className="flex shrink-0 items-center justify-between px-3 pt-1.5 pb-1 text-2xs font-medium text-muted-foreground">
                <span>
                  {currentScopeTitle}
                  {visibleModels.length > 0 && (
                    <span className="ml-1.5 font-normal tabular-nums text-muted-foreground/70">
                      ({visibleModels.length})
                    </span>
                  )}
                </span>
                {isSearching && (
                  <span className="text-3xs font-normal text-muted-foreground/70">All providers</span>
                )}
              </div>

              {/* Scrollable Model List with ACP-on-top subheadings */}
              <div className="relative min-h-0 flex-1 overflow-hidden">
                {scrollFade.top && (
                  <div
                    aria-hidden="true"
                    className="pointer-events-none absolute inset-x-0 top-0 z-10 h-4 bg-gradient-to-b from-popover/85 to-transparent"
                  />
                )}
                {scrollFade.bottom && (
                  <div
                    aria-hidden="true"
                    className="pointer-events-none absolute inset-x-0 bottom-0 z-10 h-5 bg-gradient-to-t from-popover/85 to-transparent"
                  />
                )}

                <div
                  ref={listViewportRef}
                  role="listbox"
                  aria-label={currentScopeTitle}
                  onScroll={updateScrollFade}
                  className="h-full overflow-x-hidden overflow-y-auto overscroll-contain px-1.5 pb-1.5"
                >
                  {visibleModels.length === 0 ? (
                    <div className="flex h-full items-center justify-center px-4 text-center text-xs text-muted-foreground">
                      {isSearching
                        ? "No models match your search."
                        : selectedTab === "favorites"
                          ? "No favorites yet — click the star on any model to pin it here."
                          : "No models available. Configure an API key, run Ollama locally, or enable an ACP agent in Providers."}
                    </div>
                  ) : (
                    <div className="flex flex-col gap-0.5">
                      {sections.map((section, sectionIdx) => {
                        const agentNeedsAuth = section.acpAgent?.authStatus?.status === "unauthenticated"
                        return (
                          <React.Fragment key={section.id}>
                            {sectionIdx > 0 && <div className="my-1 mx-2 border-b border-border/60" />}
                            {section.title && (
                              <div className="flex items-center justify-between gap-2 px-2 pt-1 pb-0.5">
                                <span className="text-3xs font-semibold uppercase tracking-wider text-muted-foreground/75">
                                  {section.title}
                                </span>
                                {agentNeedsAuth && section.acpAgent && (
                                  <button
                                    type="button"
                                    onClick={() => {
                                      setOpen(false)
                                      useSettingsModalStore
                                        .getState()
                                        .openSettings("providers", section.acpAgent!.id)
                                    }}
                                    className="rounded px-1.5 py-0.5 text-3xs font-medium text-amber-600 hover:bg-amber-500/15 dark:text-amber-400"
                                  >
                                    Sign in
                                  </button>
                                )}
                              </div>
                            )}
                            {section.models.map((model) => {
                              const key = modelItemKey(model)
                              const fav = isPinned(model.provider, model.model_id)
                              return (
                                <ModelListRow
                                  key={`${section.id}-${key}`}
                                  itemKey={key}
                                  model={model}
                                  providerLabel={getProviderDisplayName(model.provider, externalAgentLabels)}
                                  isSelected={isRowSelected(model)}
                                  isHighlighted={activeHighlightedKey === key}
                                  isFavorite={fav}
                                  favoriteStarOnHover={selectedTab === "favorites" && !isSearching}
                                  showProviderName={isSearching || selectedTab === "favorites"}
                                  onHighlight={setHighlightedKey}
                                  onSelect={handleSelectModel}
                                  onToggleFavorite={handleToggleFavorite}
                                />
                              )
                            })}
                          </React.Fragment>
                        )
                      })}
                    </div>
                  )}
                </div>
              </div>
            </div>
          </div>

          {/* Bottom Thinking Effort row (shared by both built-in models and external ACP agents) */}
          {effortState.supported && (
            <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border/70 bg-muted/40 px-3 py-2">
              <div className="flex shrink-0 items-center gap-1.5 text-xs font-medium text-muted-foreground">
                <Brain className="h-3.5 w-3.5 text-primary" aria-hidden="true" />
                <span>Thinking Effort</span>
              </div>
              <div
                role="radiogroup"
                aria-label="Thinking Effort"
                className="flex flex-wrap items-center rounded-lg bg-input/45 p-0.5"
              >
                {effortState.options.map((opt) => {
                  const checked = effortState.activeValue === opt.value
                  return (
                    <button
                      key={opt.value}
                      type="button"
                      role="radio"
                      aria-checked={checked}
                      onClick={() => handleSelectEffortValue(opt.value)}
                      className={cn(
                        "flex h-6 cursor-pointer items-center justify-center rounded-md px-2 text-xs outline-none transition-colors",
                        "focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
                        checked
                          ? "bg-background/90 font-medium text-foreground shadow-xs dark:bg-accent"
                          : "text-muted-foreground hover:text-foreground"
                      )}
                    >
                      {opt.label}
                    </button>
                  )
                })}
              </div>
            </div>
          )}
        </div>
      </PopoverContent>
    </Popover>
  )
}
