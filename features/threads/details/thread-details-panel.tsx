"use client"

import { SquareMenu } from "lucide-react"
import type { ReactNode } from "react"
import { Button } from "@/components/ui/button"
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import {
  useThreadDetailsStore,
  useThreadDetailsPresentation,
} from "@/features/threads/details/thread-details-store"
import { cn } from "@/lib/utils"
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
          "h-[29px] w-[29px] rounded-[5px] text-xs transition-colors",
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
            "h-[29px] w-[29px] rounded-[5px] text-xs transition-colors",
            isOpen ? "bg-accent text-foreground" : "text-muted-foreground hover:text-foreground"
          )}
        >
          <SquareMenu className="h-4 w-4" />
        </Button>
      </PopoverTrigger>
      <PopoverContent
        align="end"
        sideOffset={8}
        className="w-[272px] p-0 overflow-hidden bg-[#181818] border-[#2b2b2b] rounded-[8px] shadow-none backdrop-blur-none"
      >
        <ThreadDetailsCardContent onClosePopover={() => setPopoverOpen(false)} />
      </PopoverContent>
    </Popover>
  )
}

/**
 * Persistent floating card in the top-right corner of the canvas.
 */
function FloatingThreadDetailsCard() {
  return (
    <aside
      aria-label="Thread details"
      data-thread-details-panel="inline"
      className="absolute top-3 right-3 z-20 w-[272px] max-h-[calc(100%-24px)] overflow-y-auto border bg-[#181818] border-[#2b2b2b] rounded-[8px] shadow-none backdrop-blur-none"
    >
      <ThreadDetailsCardContent />
    </aside>
  )
}

export function ChatCanvasFrame({
  isEmptyWelcome,
  children,
}: {
  isEmptyWelcome: boolean
  children: ReactNode
}) {
  const { enabled, mode, inlineVisible } = useThreadDetailsPresentation()

  return (
    <div
      data-chat-canvas=""
      data-empty-welcome={String(isEmptyWelcome)}
      data-inline-details-eligible={String(enabled && mode === "inline")}
      className="flex-1 min-h-0 relative flex flex-col"
    >
      {inlineVisible && <FloatingThreadDetailsCard />}
      {children}
    </div>
  )
}
