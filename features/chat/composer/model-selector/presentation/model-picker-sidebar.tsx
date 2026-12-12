"use client"

import * as React from "react"
import { Settings2, Star } from "lucide-react"
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip"
import { cn } from "@/lib/utils"

export type ModelPickerTabId = "favorites" | string

export interface ProviderSidebarTab {
  id: string
  label: string
  logoProvider: string
  tooltip: string
  unauthenticated?: boolean
  isStandaloneAcp?: boolean
}

import { ProviderLogo } from "@/components/branding/provider-logo"

/**
 * Compact vertical icon rail (w-11) with Favorites at top, unified provider family tabs
 * (combining linked ACP agents + API providers in one tab), standalone ACP tabs, and Settings link.
 */
export const ModelPickerSidebar = React.memo(function ModelPickerSidebar({
  selectedTab,
  tabs,
  favoriteCount,
  onSelectTab,
  onFocusSearch,
  onManageProviders,
}: {
  selectedTab: ModelPickerTabId
  tabs: ReadonlyArray<ProviderSidebarTab>
  favoriteCount: number
  onSelectTab: (tab: ModelPickerTabId) => void
  onFocusSearch: () => void
  onManageProviders?: () => void
}) {
  const contentRef = React.useRef<HTMLDivElement>(null)
  const [indicatorTop, setIndicatorTop] = React.useState<number | null>(null)

  const primaryTabs = React.useMemo(() => tabs.filter((t) => !t.isStandaloneAcp), [tabs])
  const standaloneAcpTabs = React.useMemo(() => tabs.filter((t) => t.isStandaloneAcp), [tabs])

  React.useLayoutEffect(() => {
    const content = contentRef.current
    if (!content) return
    const items = Array.from(content.querySelectorAll<HTMLElement>("[data-model-picker-provider]"))
    const selectedItem = items.find((item) => item.dataset.modelPickerProvider === selectedTab)
    if (!selectedItem) {
      setIndicatorTop(null)
      return
    }
    setIndicatorTop(selectedItem.offsetTop + selectedItem.offsetHeight / 2 - 10)
  }, [tabs, selectedTab])

  const handleKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return
    if (event.key === "ArrowRight") {
      event.preventDefault()
      onFocusSearch()
      return
    }
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      const buttons = Array.from(
        event.currentTarget.querySelectorAll<HTMLButtonElement>("button:not(:disabled)")
      )
      const idx = buttons.findIndex((b) => b === document.activeElement)
      if (idx < 0 || buttons.length === 0) return
      event.preventDefault()
      const delta = event.key === "ArrowDown" ? 1 : -1
      const next = buttons[(idx + delta + buttons.length) % buttons.length]
      next?.focus()
      next?.click()
    }
  }

  const renderTabButton = (tab: ProviderSidebarTab) => {
    const selected = selectedTab === tab.id
    return (
      <div key={tab.id} className="relative w-full" data-model-picker-provider={tab.id}>
        <Tooltip>
          <TooltipTrigger asChild>
            <button
              type="button"
              aria-label={tab.label}
              aria-pressed={selected}
              onClick={() => onSelectTab(tab.id)}
              className={cn(
                "relative isolate flex aspect-square w-full cursor-pointer items-center justify-center rounded-md transition-colors outline-none",
                "hover:bg-foreground/10 focus-visible:bg-foreground/10",
                selected && "bg-foreground/[0.06]"
              )}
            >
              <ProviderLogo provider={tab.logoProvider} size={18} className="h-[18px] w-[18px]" />
              {tab.unauthenticated && (
                <span
                  aria-hidden="true"
                  className="absolute top-1 right-1 h-1.5 w-1.5 rounded-full bg-amber-500"
                />
              )}
            </button>
          </TooltipTrigger>
          <TooltipContent side="left" sideOffset={8} className="text-xs">
            {tab.tooltip}
          </TooltipContent>
        </Tooltip>
      </div>
    )
  }

  return (
    <TooltipProvider delayDuration={250}>
      <div
        role="toolbar"
        aria-label="Providers"
        aria-orientation="vertical"
        data-model-picker-sidebar="true"
        onKeyDown={handleKeyDown}
        className="w-11 shrink-0 overflow-hidden bg-muted/30"
      >
        <div className="no-scrollbar h-full overflow-y-auto overscroll-contain">
          <div ref={contentRef} className="relative flex min-h-full flex-col gap-1 p-1">
            {indicatorTop !== null && (
              <div
                data-model-picker-selected-indicator="true"
                className="pointer-events-none absolute right-1 z-10 h-5 w-[3px] rounded-full bg-primary transition-[top] duration-200 ease-out"
                style={{ top: indicatorTop }}
              />
            )}

            {/* Favorites star tab */}
            <div className="relative w-full" data-model-picker-provider="favorites">
              <Tooltip>
                <TooltipTrigger asChild>
                  <button
                    type="button"
                    aria-label="Favorites"
                    aria-pressed={selectedTab === "favorites"}
                    onClick={() => onSelectTab("favorites")}
                    className={cn(
                      "relative isolate flex aspect-square w-full cursor-pointer items-center justify-center rounded-md transition-colors outline-none",
                      "hover:bg-foreground/10 focus-visible:bg-foreground/10",
                      selectedTab === "favorites"
                        ? "text-warning"
                        : "text-muted-foreground hover:text-foreground"
                    )}
                  >
                    <Star
                      aria-hidden="true"
                      className={cn(
                        "h-[18px] w-[18px] shrink-0",
                        selectedTab === "favorites" && "fill-current"
                      )}
                    />
                  </button>
                </TooltipTrigger>
                <TooltipContent side="left" sideOffset={8} className="text-xs">
                  Favorites{favoriteCount > 0 ? ` (${favoriteCount})` : ""}
                </TooltipContent>
              </Tooltip>
            </div>

            <div className="mx-1 border-b border-border/70" aria-hidden="true" />

            {/* Unified provider family tabs (API + linked ACP in the same tab) */}
            {primaryTabs.map(renderTabButton)}

            {/* Standalone ACP agent tabs (e.g. OpenCode) */}
            {standaloneAcpTabs.length > 0 && (
              <>
                {primaryTabs.length > 0 && (
                  <div className="mx-1 border-b border-border/70" aria-hidden="true" />
                )}
                {standaloneAcpTabs.map(renderTabButton)}
              </>
            )}

            {/* Quick link to unified Providers settings */}
            {onManageProviders && (
              <div className="mt-auto pt-1">
                <div className="mx-1 mb-1 border-b border-border/70" aria-hidden="true" />
                <Tooltip>
                  <TooltipTrigger asChild>
                    <button
                      type="button"
                      aria-label="Manage Providers"
                      onClick={onManageProviders}
                      className="flex aspect-square w-full cursor-pointer items-center justify-center rounded-md text-muted-foreground transition-colors outline-none hover:bg-foreground/10 hover:text-foreground focus-visible:bg-foreground/10"
                    >
                      <Settings2 className="h-4 w-4 shrink-0" />
                    </button>
                  </TooltipTrigger>
                  <TooltipContent side="left" sideOffset={8} className="text-xs">
                    Manage Providers
                  </TooltipContent>
                </Tooltip>
              </div>
            )}
          </div>
        </div>
      </div>
    </TooltipProvider>
  )
})
