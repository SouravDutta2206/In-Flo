"use client"

import { SquareMenu } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import { useThreadDetailsStore } from "@/features/threads/details/thread-details-store"
import { cn } from "@/lib/utils"
import { useThreadDetailsPresentation } from "@/features/threads/details/use-thread-details-presentation"
import { ThreadDetailsCardContent } from "@/features/threads/details/thread-details-card"

/**
 * Top-bar toggle button matching T3 Code's PanelLayoutControls.tsx (SquareMenu icon).
 */
export function ThreadDetailsToggle() {
  const { mode, isOpen, enabled } = useThreadDetailsPresentation()
  const toggleForMode = useThreadDetailsStore((s) => s.toggleForMode)
  const setPopoverOpen = useThreadDetailsStore((s) => s.setPopoverOpen)

  if (!enabled) return null

  if (mode === "inline") {
    return (
      <Button
        variant="ghost"
        size="icon"
        aria-pressed={isOpen}
        aria-label="Toggle thread details"
        title={isOpen ? "Hide thread details" : "Show thread details"}
        onClick={() => toggleForMode("inline")}
        className={cn(
          "h-7 w-7 rounded-md transition-colors",
          isOpen ? "bg-accent text-foreground" : "text-muted-foreground hover:text-foreground"
        )}
      >
        <SquareMenu className="h-4 w-4" />
      </Button>
    )
  }

  return (
    <Popover open={isOpen} onOpenChange={setPopoverOpen}>
      <PopoverTrigger asChild>
        <Button
          variant="ghost"
          size="icon"
          aria-pressed={isOpen}
          aria-label="Toggle thread details"
          title="Toggle thread details"
          className={cn(
            "h-7 w-7 rounded-md transition-colors",
            isOpen ? "bg-accent text-foreground" : "text-muted-foreground hover:text-foreground"
          )}
        >
          <SquareMenu className="h-4 w-4" />
        </Button>
      </PopoverTrigger>
      <PopoverContent
        align="end"
        sideOffset={8}
        className="w-[272px] p-0 bg-card/95 backdrop-blur-md border-border rounded-2xl shadow-2xl overflow-hidden"
      >
        <ThreadDetailsCardContent onClosePopover={() => setPopoverOpen(false)} />
      </PopoverContent>
    </Popover>
  )
}

/**
 * Persistent floating card in the top-right corner of the canvas.
 */
export function FloatingThreadDetailsCard() {
  const { inlineVisible } = useThreadDetailsPresentation()

  if (!inlineVisible) return null

  return (
    <aside
      aria-label="Thread details"
      data-thread-details-panel="inline"
      className="absolute top-3 right-3 z-20 w-[272px] max-h-[calc(100%-24px)] overflow-y-auto rounded-2xl border border-border bg-card/90 backdrop-blur-md shadow-2xl"
    >
      <ThreadDetailsCardContent />
    </aside>
  )
}
